import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLocalManualCommitmentsAdapter } from "../src/adapters/local-manual-commitments.js";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-manual-commitments-"));
  const file = path.join(dir, "commitments.json");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file };
}

function document(commitments = []) {
  return JSON.stringify({ version: 1, commitments }, null, 2);
}

function commitment(overrides = {}) {
  return {
    id: "resit-atds",
    title: "ATDS resit",
    domain: "academic",
    kind: "resit",
    obligation: "required",
    status: "active",
    confirmedAt: "2026-08-28T12:00:00+03:00",
    startsAt: "2026-09-11T12:00:00+03:00",
    endsAt: "2026-09-11T13:30:00+03:00",
    ...overrides,
  };
}

test("missing manual source is a failure, never authoritative empty", async (t) => {
  const { file } = fixture(t);
  const adapter = createLocalManualCommitmentsAdapter({ filePath: file });
  await assert.rejects(adapter.read(), (error) => error.code === "manual_commitment_source_unavailable");
});

test("valid empty document is authoritative empty", async (t) => {
  const { file } = fixture(t);
  fs.writeFileSync(file, document([]));
  const adapter = createLocalManualCommitmentsAdapter({ filePath: file, now: () => 1_000_000 });
  const result = await adapter.read();
  assert.equal(result.complete, true);
  assert.deepEqual(result.items, []);
  assert.equal(result.cursor.document_version, 1);
  assert.equal(result.cursor.commitment_count, 0);
});

test("valid commitments become privacy-minimal replayable items", async (t) => {
  const { file } = fixture(t);
  fs.writeFileSync(file, document([commitment()]));
  const adapter = createLocalManualCommitmentsAdapter({ filePath: file, account: "user", now: () => 2_000_000 });
  const result = await adapter.read();
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].entityType, "manual_commitment");
  assert.equal(result.items[0].entityKey, "resit-atds");
  assert.equal(result.items[0].payload.title, "ATDS resit");
  assert.equal(result.items[0].evidence.source, "local_manual_commitments");
  assert.equal(Object.hasOwn(result.items[0].evidence, "filePath"), false);
});

test("duplicate ids fail closed instead of last-write-wins", async (t) => {
  const { file } = fixture(t);
  fs.writeFileSync(file, document([commitment(), commitment({ title: "Different" })]));
  const adapter = createLocalManualCommitmentsAdapter({ filePath: file });
  await assert.rejects(adapter.read(), (error) => error.code === "duplicate_manual_commitment_id");
});

test("invalid document version and malformed JSON fail closed", async (t) => {
  const { file } = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ version: 2, commitments: [] }));
  const adapter = createLocalManualCommitmentsAdapter({ filePath: file });
  await assert.rejects(adapter.read(), (error) => error.code === "invalid_manual_commitment_document");

  fs.writeFileSync(file, "{");
  await assert.rejects(adapter.read(), (error) => error.code === "invalid_manual_commitment_document");
});
