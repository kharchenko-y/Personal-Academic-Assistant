// #181 P1-3: single-flight cleanup when every reader slot is used. Offline; fake workers only.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { PublishedReaderPool, waitBounded } from "../src/publication/published-reader-pool.js";
import { createPublishedRequestRunner } from "../src/mcp/academic-refresh-server.js";

const CONFIG = Object.freeze({
  dbPath: process.platform === "win32" ? "C:\\tmp\\jarvis.sqlite" : "/tmp/jarvis.sqlite",
  moodleAccount: "emokymai.vu.lt",
  calendarMode: "disabled",
  calendarAccount: null,
  gmailMode: "disabled",
  gmailAccount: null,
  storeRole: "test",
  runningSha: "unknown",
  instanceId: "test",
  bindingSetId: "0123456789abcdef01234567",
  readSource: "published_generation",
  publicationRoot: process.platform === "win32" ? "C:\\tmp\\published" : "/tmp/published",
  horizonDays: 14,
});
const SUCCESS = Object.freeze({ synthetic: "result" });

class FakeWorker extends EventEmitter {
  constructor(script) {
    super();
    this.terminated = false;
    queueMicrotask(() => script(this));
  }

  terminate() {
    this.terminated = true;
    queueMicrotask(() => this.emit("exit", 1));
    return Promise.resolve(1);
  }
}

function fullPool() {
  const pool = new PublishedReaderPool({ capacity: 1 });
  const rid = pool.tryReserve();
  pool.onExit(rid); // confirmed exit, pin not proven absent: needs an exact cleanup
  assert.equal(pool.tryReserve(), null);
  return { pool, rid };
}

// The runner's timers are unref'd (the HTTP server keeps the process alive in production).
function keepAlive(t) {
  const handle = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(handle));
}

const readerScript = (worker) => {
  worker.emit("message", { type: "pinned" });
  worker.emit("message", { type: "own_pin_clear" });
  worker.emit("message", { type: "result", result: SUCCESS });
  worker.emit("exit", 0);
};

test("#181 P1-3: a failed cleanup-worker start does not pin the flight; the next request cleans and reads", async (t) => {
  keepAlive(t);
  const { pool, rid } = fullPool();
  const starts = { cleanup: 0, reader: 0 };
  const runner = createPublishedRequestRunner({
    pool,
    createWorker(url, options) {
      if (String(url).endsWith("published-cleanup-worker.js")) {
        starts.cleanup += 1;
        if (starts.cleanup === 1) throw new Error("synthetic constructor failure");
        assert.deepEqual(options.workerData.confirmed, [rid]);
        return new FakeWorker((worker) => {
          worker.emit("message", { type: "cleanup_report", removed: [rid], absent: [] });
          worker.emit("exit", 0);
        });
      }
      starts.reader += 1;
      return new FakeWorker(readerScript);
    },
  });
  const request = () => runner({ config: CONFIG, nowUnix: 1, deadlineAtMs: Date.now() + 2_000 });

  const first = await request();
  assert.equal(first.kind, "adapter_failure");
  assert.equal(first.failure.domainCode, "publication_reader_backlog");
  assert.equal(pool.cleanupFlight, null, "the failed start leaves no flight behind");

  const second = await request();
  assert.equal(second, SUCCESS);
  assert.equal(starts.cleanup, 2);
  assert.equal(starts.reader, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pool.used, 0);
  assert.equal(pool.snapshot().cleanupStartFailures, 1);
});

test("#181 P1-3: requests join one cleanup with different deadlines; a cancelled waiter removes its listener and timer", async (t) => {
  keepAlive(t);
  const { pool, rid } = fullPool();
  let finishCleanup;
  let cleanupStarts = 0;
  const runner = createPublishedRequestRunner({
    pool,
    createWorker(url) {
      if (String(url).endsWith("published-cleanup-worker.js")) {
        cleanupStarts += 1;
        return new FakeWorker((worker) => {
          finishCleanup = () => {
            worker.emit("message", { type: "cleanup_report", removed: [], absent: [rid] });
            worker.emit("exit", 0);
          };
        });
      }
      return new FakeWorker(readerScript);
    },
  });

  let added = 0;
  let removed = 0;
  const controller = new AbortController();
  const signal = controller.signal;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (...args) => { added += 1; return add(...args); };
  signal.removeEventListener = (...args) => { removed += 1; return remove(...args); };

  const short = runner({ config: CONFIG, nowUnix: 1, deadlineAtMs: Date.now() + 150 });
  const cancelled = runner({ config: CONFIG, nowUnix: 1, deadlineAtMs: Date.now() + 5_000, signal });
  const long = runner({ config: CONFIG, nowUnix: 1, deadlineAtMs: Date.now() + 5_000 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await assert.rejects(cancelled, { code: "request_deadline_exceeded" });
  assert.equal(added, removed, "the cancelled waiter removed its abort listener");
  await assert.rejects(short, { code: "request_deadline_exceeded" });
  finishCleanup();
  assert.equal(await long, SUCCESS);
  assert.equal(cleanupStarts, 1, "one shared cleanup");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pool.used, 0);
});

test("#181 P1-3: a worker constructor failure releases the reservation; exit is counted after the reply", async (t) => {
  keepAlive(t);
  const pool = new PublishedReaderPool({ capacity: 2 });
  let mode = "throw";
  let lateExit;
  const runner = createPublishedRequestRunner({
    pool,
    createWorker() {
      if (mode === "throw") throw new Error("synthetic constructor failure");
      return new FakeWorker((worker) => {
        worker.emit("message", { type: "pinned" });
        worker.emit("message", { type: "result", result: SUCCESS }); // reply before own-pin proof
        lateExit = () => worker.emit("exit", 0);
      });
    },
  });
  await assert.rejects(runner({ config: CONFIG, nowUnix: 1, deadlineAtMs: Date.now() + 1_000 }), { code: "internal_transport_error" });
  assert.equal(pool.used, 0);
  mode = "reply";
  assert.equal(await runner({ config: CONFIG, nowUnix: 1, deadlineAtMs: Date.now() + 1_000 }), SUCCESS);
  assert.equal(pool.snapshot().live, 1);
  lateExit();
  const snapshot = pool.snapshot();
  assert.equal(snapshot.live, 0);
  assert.equal(snapshot.pendingCleanup, 1, "no own-pin proof: the slot waits for an exact cleanup");
  assert.equal(pool.confirmedBatch().length, 1);
});

test("#181 P1-3: waitBounded clears the losing timer and listener on every outcome", async (t) => {
  keepAlive(t);
  const signal = new AbortController().signal;
  let removed = 0;
  const remove = signal.removeEventListener.bind(signal);
  signal.removeEventListener = (...args) => { removed += 1; return remove(...args); };
  assert.deepEqual(await waitBounded(Promise.resolve({ status: "cleaned" }), { deadlineAt: Date.now() + 10_000, signal }), { status: "cleaned" });
  assert.deepEqual(await waitBounded(new Promise(() => {}), { deadlineAt: Date.now() + 20, signal }), { status: "deadline" });
  assert.equal(removed, 2);
});
