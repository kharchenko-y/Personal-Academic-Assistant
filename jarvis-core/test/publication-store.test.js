// #181 published generation: metadata, owner operations, restrictions, retention and pins.
// Offline only: temp publication roots, dummy candidate files, synthetic evidence. No Jarvis data.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash, randomBytes } from "node:crypto";

import {
  PUBLICATION_CANONICAL_SCOPES,
  PUBLICATION_LIMITS,
  addRestriction,
  admitPublishedRead,
  cleanConfirmedPins,
  commitPublicationAttempt,
  liftRestrictionWithEvidence,
  newServerInstanceId,
  ownerEnablePublication,
  ownerResetPublication,
  ownerRevokePublication,
  publicationPaths,
  publicationSourceView,
  readPublicationPair,
  recordWriterRecoveryObservation,
  releaseOwnPin,
  runPublicationRetention,
  startPublicationAttempt,
  withPublicationLock,
} from "../src/publication/publication-store.js";
import { canonicalPublicationRoot, publicationLockName } from "../src/publication/publication-lock.js";
import { ACADEMIC_FRESHNESS_POLICY } from "../src/freshness.js";

const T0 = 1_800_000_000;
const MOODLE = PUBLICATION_CANONICAL_SCOPES.moodle.scopes;
const BINDING = Object.freeze({
  moodle: { mode: "bound", account: "emokymai.vu.lt" },
  calendar: { mode: "bound", account: "primary-calendar" },
  gmail: { mode: "disabled", account: null },
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "jarvis-pub-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "published");
  fs.mkdirSync(root);
  return { dir, root };
}

function evidenceAll(atUnix, { moodle = MOODLE, calendar = PUBLICATION_CANONICAL_SCOPES.calendar.scopes } = {}) {
  return {
    moodle: Object.fromEntries(MOODLE.map((scope) => [scope, moodle.includes(scope) ? { committedAtUnix: atUnix } : null])),
    calendar: Object.fromEntries(PUBLICATION_CANONICAL_SCOPES.calendar.scopes.map((scope) => [scope,
      calendar.includes(scope) ? { committedAtUnix: atUnix } : null])),
  };
}

function dummyCandidate(root, evidence) {
  const staging = path.join(publicationPaths(root).staging, `cand-${randomBytes(4).toString("hex")}.sqlite`);
  const bytes = randomBytes(64);
  fs.writeFileSync(staging, bytes);
  return {
    stagingPath: staging,
    fileSha256: randomBytes(32).toString("hex"),
    sizeBytes: bytes.length,
    durableFingerprint: randomBytes(32).toString("hex"),
    evidence,
  };
}

async function attempt(root, at, sources, { candidate = null, outcome = "completed" } = {}) {
  const identity = await startPublicationAttempt(root, { boundSources: Object.keys(sources), nowUnix: at });
  return commitPublicationAttempt(root, identity, { outcome, sources, candidate, nowUnix: at + 10 });
}

async function manifestOf(root) {
  return withPublicationLock(root, { deadlineAt: Date.now() + 2_000 }, () => readPublicationPair(root).manifest);
}

// ------------------------------------------------------------------ lock name

test("#181 lock: name is derived from the canonical root only and rejects unsupported roots", (t) => {
  const { root, dir } = fixture(t);
  const a = publicationLockName(root);
  const b = publicationLockName(root + path.sep);
  assert.equal(a.endpoint, b.endpoint);
  assert.match(a.name, /^jarvis-publication-[0-9a-f]{32}$/);
  assert.throws(() => canonicalPublicationRoot("relative\\path"), { code: "publication_root_invalid" });
  assert.throws(() => canonicalPublicationRoot(path.join(dir, "missing")), { code: "publication_root_invalid" });
  const link = path.join(dir, "link");
  fs.symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => canonicalPublicationRoot(link), { code: "publication_root_reparse_or_not_directory" });
  if (process.platform === "win32") {
    const cyr = path.join(dir, "публикация");
    fs.mkdirSync(cyr);
    assert.throws(() => canonicalPublicationRoot(cyr), { code: "publication_root_unsupported_format" });
  }
});

test("#181 lock: a second holder of the same root is contended until the first releases", async (t) => {
  const { root } = fixture(t);
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  let release;
  const held = withPublicationLock(root, { deadlineAt: Date.now() + 5_000 }, () => new Promise((resolve) => { release = resolve; }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const started = Date.now();
  await assert.rejects(withPublicationLock(root, { deadlineAt: Date.now() + 5_000, waitMs: 150 }, () => "never"),
    { code: "publication_lock_contended" });
  assert.ok(Date.now() - started < 1_500);
  release();
  await held;
  assert.equal(await withPublicationLock(root, { deadlineAt: Date.now() + 1_000 }, () => "entered"), "entered");
});

// ------------------------------------------------------------------ metadata

test("#181 metadata: enable writes a consistent pair with publication_reset on every canonical scope", async (t) => {
  const { root } = fixture(t);
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  const manifest = await manifestOf(root);
  assert.equal(manifest.generation, null);
  assert.deepEqual(Object.keys(manifest.sourceState.moodle.restriction.scopes).sort(), [...MOODLE].sort());
  assert.equal(manifest.sourceState.moodle.restriction.reason, "publication_reset");
  assert.equal(manifest.sourceState.calendar.restriction.reason, "publication_reset");
  assert.equal(manifest.sourceState.gmail.restriction, null);
});

test("#181 metadata: unknown, oversized or inconsistent nested fields fail closed on read", async (t) => {
  const { root } = fixture(t);
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  const p = publicationPaths(root);
  const auth = JSON.parse(fs.readFileSync(p.authorization, "utf8"));
  const manifest = JSON.parse(fs.readFileSync(p.manifest, "utf8"));
  const cases = [
    [p.authorization, { ...auth, binding: { ...auth.binding, moodle: { ...auth.binding.moodle, extra: 1 } } }],
    [p.authorization, { ...auth, binding: { ...auth.binding, gmail: { mode: "disabled", account: "x" } } }],
    [p.authorization, { ...auth, extra: true }],
    [p.manifest, { ...manifest, sourceState: { ...manifest.sourceState,
      moodle: { restriction: { ...manifest.sourceState.moodle.restriction, scopes: { not_a_scope: { afterUnix: T0 } } } } } }],
    [p.manifest, { ...manifest, sourceState: { ...manifest.sourceState,
      gmail: { restriction: { reason: "refresh_failed", sinceUnix: T0, scopes: { academic_mail_receipts: { afterUnix: T0 } } } } } }],
    [p.manifest, { ...manifest, attempt: { seq: 1, startedAtUnix: T0, finishedAtUnix: null, outcome: "started",
      publication: "not_attempted", boundSources: ["gmail"], sources: { gmail: "unknown" } } }],
    [p.manifest, { ...manifest, attempt: { seq: 1, startedAtUnix: T0, finishedAtUnix: null, outcome: "completed",
      publication: "published", boundSources: ["moodle"], sources: { moodle: "verified" } } }],
    [p.manifest, { ...manifest, padding: "x".repeat(PUBLICATION_LIMITS.maxMetadataBytes) }],
  ];
  for (const [file, value] of cases) {
    const original = fs.readFileSync(file);
    fs.writeFileSync(file, JSON.stringify(value));
    await assert.rejects(withPublicationLock(root, { deadlineAt: Date.now() + 1_000 }, () => readPublicationPair(root)),
      { code: "publication_metadata_invalid" });
    fs.writeFileSync(file, original);
  }
  fs.writeFileSync(p.manifest, "");
  await assert.rejects(withPublicationLock(root, { deadlineAt: Date.now() + 1_000 }, () => readPublicationPair(root)),
    { code: "publication_metadata_invalid" });
});

test("#181 metadata: a reset interrupted between the two writes fails closed; a repeat moves to a newer epoch", async (t) => {
  const { root } = fixture(t);
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  const stale = await startPublicationAttempt(root, { boundSources: ["moodle"], nowUnix: T0 + 1 });
  await assert.rejects(ownerResetPublication(root, { nowUnix: T0 + 2, faults: { throwAt: "after_authorization" } }),
    { code: "publication_fault_injected" });
  await assert.rejects(withPublicationLock(root, { deadlineAt: Date.now() + 1_000 }, () => readPublicationPair(root)),
    { code: "publication_epoch_mismatch" });
  await assert.rejects(startPublicationAttempt(root, { boundSources: ["moodle"], nowUnix: T0 + 3 }),
    { code: "publication_epoch_mismatch" });
  const repeated = await ownerResetPublication(root, { nowUnix: T0 + 4 });
  assert.equal(repeated.epoch, 3);
  const manifest = await manifestOf(root);
  assert.equal(manifest.epoch, 3);
  assert.equal(manifest.generation, null);
  await assert.rejects(commitPublicationAttempt(root, stale, { outcome: "completed", sources: { moodle: "verified" }, nowUnix: T0 + 5 }),
    { code: "attempt_finish_rejected" });
});

test("#181 metadata: revoked publication refuses attempts, reset and reader admission", async (t) => {
  const { root } = fixture(t);
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  await ownerRevokePublication(root, { nowUnix: T0 + 1 });
  await assert.rejects(startPublicationAttempt(root, { boundSources: ["moodle"], nowUnix: T0 + 2 }), { code: "publication_revoked" });
  await assert.rejects(ownerResetPublication(root, { nowUnix: T0 + 3 }), { code: "publication_revoked" });
  await assert.rejects(admitPublishedRead({ root, deadlineAt: Date.now() + 2_000, readerBindingSetId: null,
    sid: newServerInstanceId(), rid: "1" }), (error) => error.code === "publication_revoked" && error.pinState === "clear");
  assert.deepEqual(fs.readdirSync(publicationPaths(root).pins), []);
});

// ------------------------------------------------------------------ P1-1 restrictions

test("#181 P1-1: an older checkpoint never lifts a restriction advanced by a second failure; a missing scope keeps it", async (t) => {
  const { root } = fixture(t);
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  await attempt(root, T0 + 50, { moodle: "verified" }, { candidate: dummyCandidate(root, evidenceAll(T0 + 55)) });
  assert.equal((await manifestOf(root)).sourceState.moodle.restriction, null);

  await attempt(root, T0 + 100, { moodle: "failed" }); // restriction watermark T0+110
  // between the failures one scope is re-checked at T0+150 and courses disappears
  await attempt(root, T0 + 200, { moodle: "failed" }); // watermark advances to T0+210
  const before = (await manifestOf(root)).sourceState.moodle.restriction;
  assert.equal(before.sinceUnix, T0 + 110);
  assert.ok(Object.values(before.scopes).every((scope) => scope.afterUnix === T0 + 210));

  const stale = evidenceAll(T0 + 150, { moodle: MOODLE.filter((scope) => scope !== "active_courses") });
  await attempt(root, T0 + 300, { moodle: "verified" }, { candidate: dummyCandidate(root, stale) });
  const after = (await manifestOf(root)).sourceState.moodle.restriction;
  assert.notEqual(after, null, "a check older than the second failure must not lift the restriction");
  assert.deepEqual(Object.keys(after.scopes).sort(), [...MOODLE].sort());
  assert.equal(after.sinceUnix, T0 + 110, "the displayed start stays the first failure");
});

test("#181 P1-1: partial re-verification keeps exactly the unverified scopes; full re-verification lifts", async (t) => {
  const { root } = fixture(t);
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  await attempt(root, T0 + 100, { moodle: "failed" });
  const partial = evidenceAll(T0 + 400, { moodle: MOODLE.slice(0, 4) });
  await attempt(root, T0 + 300, { moodle: "verified" }, { candidate: dummyCandidate(root, partial) });
  const kept = (await manifestOf(root)).sourceState.moodle.restriction;
  assert.deepEqual(Object.keys(kept.scopes).sort(), [...MOODLE.slice(4)].sort());
  // one required scope still missing although every other scope is newer
  const allButOne = evidenceAll(T0 + 500, { moodle: MOODLE.filter((scope) => scope !== "recent_course_updates") });
  await attempt(root, T0 + 450, { moodle: "verified" }, { candidate: dummyCandidate(root, allButOne) });
  assert.deepEqual(Object.keys((await manifestOf(root)).sourceState.moodle.restriction.scopes), ["recent_course_updates"]);
  await attempt(root, T0 + 600, { moodle: "verified" }, { candidate: dummyCandidate(root, evidenceAll(T0 + 650)) });
  assert.equal((await manifestOf(root)).sourceState.moodle.restriction, null);
});

test("#181 P1-1: a copied old check after a reset does not lift publication_reset", async (t) => {
  const { root } = fixture(t);
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  await attempt(root, T0 + 10, { moodle: "verified" }, { candidate: dummyCandidate(root, evidenceAll(T0 + 20)) });
  assert.equal((await manifestOf(root)).sourceState.moodle.restriction, null);
  await ownerResetPublication(root, { nowUnix: T0 + 1_000 });
  await attempt(root, T0 + 1_100, { moodle: "verified" }, { candidate: dummyCandidate(root, evidenceAll(T0 + 20)) });
  const restriction = (await manifestOf(root)).sourceState.moodle.restriction;
  assert.equal(restriction.reason, "publication_reset");
  assert.equal(Object.keys(restriction.scopes).length, MOODLE.length);
});

test("#181 P1-1: scopes of one source keep their own thresholds; equal seconds keep the restriction", () => {
  const manifest = { sourceState: { moodle: { restriction: null }, calendar: { restriction: null }, gmail: { restriction: null } } };
  addRestriction(manifest, "moodle", "refresh_failed", T0 + 100, ["active_assignments"]);
  addRestriction(manifest, "moodle", "refresh_failed", T0 + 300, ["recent_announcements"]);
  assert.deepEqual(manifest.sourceState.moodle.restriction.scopes, {
    active_assignments: { afterUnix: T0 + 100 },
    recent_announcements: { afterUnix: T0 + 300 },
  });
  liftRestrictionWithEvidence(manifest, "moodle", { moodle: {
    active_assignments: { committedAtUnix: T0 + 200 }, recent_announcements: { committedAtUnix: T0 + 200 },
  } });
  assert.deepEqual(Object.keys(manifest.sourceState.moodle.restriction.scopes), ["recent_announcements"]);
  liftRestrictionWithEvidence(manifest, "moodle", { moodle: { recent_announcements: { committedAtUnix: T0 + 300 } } });
  assert.notEqual(manifest.sourceState.moodle.restriction, null, "equal seconds do not prove order");
  liftRestrictionWithEvidence(manifest, "moodle", { moodle: { recent_announcements: { committedAtUnix: T0 + 301 } } });
  assert.equal(manifest.sourceState.moodle.restriction, null);
  assert.throws(() => addRestriction(manifest, "moodle", "refresh_failed", T0, ["calendar_registry"]),
    { code: "publication_restriction_scope_invalid" });
});

test("#181 P1-1: a Calendar success does not lift the Moodle restriction", async (t) => {
  const { root } = fixture(t);
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  await attempt(root, T0 + 10, { moodle: "verified", calendar: "verified" }, { candidate: dummyCandidate(root, evidenceAll(T0 + 20)) });
  await attempt(root, T0 + 100, { moodle: "failed", calendar: "verified" },
    { candidate: dummyCandidate(root, evidenceAll(T0 + 150)), outcome: "stopped" });
  const manifest = await manifestOf(root);
  assert.equal(manifest.sourceState.moodle.restriction.reason, "refresh_failed");
  assert.equal(manifest.sourceState.calendar.restriction, null);
  const view = publicationSourceView(manifest);
  assert.equal(view.moodle.restriction, "refresh_failed");
  assert.equal(view.calendar.restriction, null);

});

test("#181 P1-1: an attempt that never finished becomes refresh_unconfirmed; a restart gives no refresh evidence", async (t) => {
  const { root } = fixture(t);
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  await attempt(root, T0 + 10, { moodle: "verified" }, { candidate: dummyCandidate(root, evidenceAll(T0 + 20)) });
  await startPublicationAttempt(root, { boundSources: ["moodle"], nowUnix: T0 + 100 });
  let manifest = await manifestOf(root);
  assert.equal(publicationSourceView(manifest).moodle.unconfirmed, true);
  await startPublicationAttempt(root, { boundSources: ["moodle"], nowUnix: T0 + 200 });
  manifest = await manifestOf(root);
  assert.equal(manifest.sourceState.moodle.restriction.reason, "refresh_unconfirmed");
  assert.ok(Object.values(manifest.sourceState.moodle.restriction.scopes).every((scope) => scope.afterUnix === T0 + 200));
});

// ------------------------------------------------------------------ P1-2 retention and pins

async function publishTwo(root) {
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  const first = await attempt(root, T0 + 10, { moodle: "verified" }, { candidate: dummyCandidate(root, evidenceAll(T0 + 20)) });
  return first.generation;
}

test("#181 P1-2: an empty, truncated, oversized or foreign pin entry skips the whole retention pass", async (t) => {
  const { root } = fixture(t);
  const first = await publishTwo(root);
  const p = publicationPaths(root);
  const sid = newServerInstanceId();
  const invalid = [
    ["empty", () => fs.writeFileSync(path.join(p.pins, `${sid}.1.pin`), "")],
    ["truncated", () => fs.writeFileSync(path.join(p.pins, `${sid}.1.pin`), first.slice(0, 12))],
    ["padded", () => fs.writeFileSync(path.join(p.pins, `${sid}.1.pin`), `${first}\n`)],
    ["oversized", () => fs.writeFileSync(path.join(p.pins, `${sid}.1.pin`), "g".repeat(PUBLICATION_LIMITS.maxPinBytes + 1))],
    ["foreign-name", () => fs.writeFileSync(path.join(p.pins, "synthetic.1.pin"), first)],
    ["directory", () => fs.mkdirSync(path.join(p.pins, `${sid}.1.pin`))],
  ];
  for (const [label, make] of invalid) {
    make();
    const second = await attempt(root, T0 + 100, { moodle: "verified" }, { candidate: dummyCandidate(root, evidenceAll(T0 + 120)) });
    assert.equal(second.retention.skipped, "pin_evidence_invalid", label);
    assert.equal(second.retention.deleted, 0, label);
    assert.ok(fs.existsSync(path.join(p.generations, first)), `${label}: the unidentified pin keeps every copy`);
    fs.rmSync(path.join(p.pins, label === "foreign-name" ? "synthetic.1.pin" : `${sid}.1.pin`), { recursive: true, force: true });
  }
  // after a confirmed exact cleanup, retention may proceed
  const manifest = await manifestOf(root);
  for (let pass = 0; pass < 4; pass += 1) {
    const report = await withPublicationLock(root, { deadlineAt: Date.now() + 1_000 }, () => runPublicationRetention(root, manifest));
    assert.equal(report.skipped, null);
    assert.ok(report.deleted <= PUBLICATION_LIMITS.maxRetentionDeleteAttemptsPerHold);
  }
  assert.equal(fs.existsSync(path.join(p.generations, first)), false);
  assert.deepEqual(fs.readdirSync(p.generations), [manifest.generation.name]);
  assert.ok(fs.existsSync(path.join(p.generations, manifest.generation.name)));
});

test("#181 P1-2: a valid pin protects its copy; retention budget counts failed attempts and pin entries", async (t) => {
  const { root } = fixture(t);
  const first = await publishTwo(root);
  const p = publicationPaths(root);
  const sid = newServerInstanceId();
  fs.writeFileSync(path.join(p.pins, `${sid}.7.pin`), first);
  for (let index = 0; index < 6; index += 1) {
    fs.writeFileSync(path.join(p.generations, `gen-17000000${String(index).padStart(2, "0")}-0000000${index}.sqlite`), "x");
  }
  const third = await attempt(root, T0 + 200, { moodle: "verified" }, { candidate: dummyCandidate(root, evidenceAll(T0 + 220)) });
  assert.equal(third.retention.skipped, null);
  assert.ok(third.retention.deleted + third.retention.failed <= PUBLICATION_LIMITS.maxRetentionDeleteAttemptsPerHold);
  assert.ok(fs.existsSync(path.join(p.generations, first)), "the pinned generation survives");

  for (let index = 0; index <= PUBLICATION_LIMITS.maxRetentionPinEntries; index += 1) {
    fs.writeFileSync(path.join(p.pins, `${sid}.${index + 100}.pin`), first);
  }
  const manifest = await manifestOf(root);
  const overBudget = await withPublicationLock(root, { deadlineAt: Date.now() + 2_000 }, () => runPublicationRetention(root, manifest));
  assert.equal(overBudget.skipped, "pin_evidence_over_budget");
  assert.equal(overBudget.deleted, 0);
});

test("#181 P1-2: cleanup counts every unlink attempt against the 64-operation budget", (t) => {
  const { root } = fixture(t);
  const p = publicationPaths(root);
  fs.mkdirSync(p.pins, { recursive: true });
  const sid = newServerInstanceId();
  const confirmed = [];
  for (let index = 1; index <= 70; index += 1) {
    const rid = String(index);
    confirmed.push(rid);
    if (index % 3 === 0) fs.mkdirSync(path.join(p.pins, `${sid}.${rid}.pin`)); // unlink fails: entry stays
    else if (index % 3 === 1) fs.writeFileSync(path.join(p.pins, `${sid}.${rid}.pin`), "gen-1800000000-00000000.sqlite");
  }
  const report = cleanConfirmedPins(root, sid, confirmed);
  assert.equal(report.operations, 64);
  assert.equal(report.deferred, 6);
  assert.equal(report.removed.length + report.absent.length + report.errors, 64);
  assert.ok(report.errors > 0);
  assert.ok(report.removed.every((rid) => Number(rid) % 3 === 1));
});

test("#181 P1-2: a pin write that fails after create removes the file or reports uncertainty", async (t) => {
  const { root } = fixture(t);
  await publishTwo(root);
  const sid = newServerInstanceId();
  const p = publicationPaths(root);
  const originalFsync = fs.fsyncSync;
  const originalUnlink = fs.unlinkSync;
  t.after(() => { fs.fsyncSync = originalFsync; fs.unlinkSync = originalUnlink; });

  // fsync fails after create; the exact removal succeeds -> clear, no file left
  fs.fsyncSync = (fd) => { if (fs.fstatSync(fd).size < 64) throw Object.assign(new Error("EIO"), { code: "EIO" }); return originalFsync(fd); };
  await assert.rejects(admitPublishedRead({ root, deadlineAt: Date.now() + 2_000, readerBindingSetId: null, sid, rid: "1" }),
    (error) => error.code === "publication_pin_write_failed" && error.pinState === "clear");
  assert.equal(fs.existsSync(path.join(p.pins, `${sid}.1.pin`)), false);

  // fsync fails and the removal fails too -> uncertain (the slot must wait for an exact cleanup)
  fs.unlinkSync = (file) => { if (String(file).endsWith(".pin")) throw Object.assign(new Error("EPERM"), { code: "EPERM" }); return originalUnlink(file); };
  await assert.rejects(admitPublishedRead({ root, deadlineAt: Date.now() + 2_000, readerBindingSetId: null, sid, rid: "2" }),
    (error) => error.code === "publication_pin_write_failed" && error.pinState === "uncertain");
  fs.fsyncSync = originalFsync;
  fs.unlinkSync = originalUnlink;
  assert.ok(fs.existsSync(path.join(p.pins, `${sid}.2.pin`)), "an interrupted pin stays until an exact cleanup");
  const manifest = await manifestOf(root);
  // its content is complete here, so it protects exactly that generation (truncated content is
  // covered by the retention test above and skips the whole pass)
  assert.equal(fs.readFileSync(path.join(p.pins, `${sid}.2.pin`), "utf8"), manifest.generation.name);
  const cleaned = cleanConfirmedPins(root, sid, ["2"]);
  assert.deepEqual(cleaned.removed, ["2"]);
  const allowed = await withPublicationLock(root, { deadlineAt: Date.now() + 1_000 }, () => runPublicationRetention(root, manifest));
  assert.equal(allowed.skipped, null);

  // an existing directory at the pin path: create fails, exact removal fails -> uncertain
  fs.mkdirSync(path.join(p.pins, `${sid}.3.pin`));
  await assert.rejects(admitPublishedRead({ root, deadlineAt: Date.now() + 2_000, readerBindingSetId: null, sid, rid: "3" }),
    (error) => error.code === "publication_pin_write_failed" && error.pinState === "uncertain");
  assert.equal(releaseOwnPin(root, sid, "4"), true, "a never-written pin is proven absent");
});

// ------------------------------------------------------------------ REV7 P1-2 canonical set

test("#181 REV7 P1-2: the canonical Moodle set is the freshness policy's scheduled set (no grades)", () => {
  assert.deepEqual([...MOODLE], Object.values(ACADEMIC_FRESHNESS_POLICY.sources).map((entry) => entry.scope));
  assert.ok(!MOODLE.includes("active_grade_items"));
  const manifest = { sourceState: { moodle: { restriction: null }, calendar: { restriction: null }, gmail: { restriction: null } } };
  assert.throws(() => addRestriction(manifest, "moodle", "refresh_failed", T0, ["active_grade_items"]),
    { code: "publication_restriction_scope_invalid" });
});

test("#181 REV7 P1-2: a failure restricts the scopes it is known to cover, else the whole canonical set", async (t) => {
  const { root } = fixture(t);
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  await attempt(root, T0 + 10, { moodle: "verified" }, { candidate: dummyCandidate(root, evidenceAll(T0 + 20)) });
  const identity = await startPublicationAttempt(root, { boundSources: ["moodle"], nowUnix: T0 + 100 });
  await commitPublicationAttempt(root, identity, { outcome: "stopped", sources: { moodle: "failed" },
    failureScopes: { moodle: ["recent_announcements", "recent_course_updates"] }, nowUnix: T0 + 110 });
  assert.deepEqual(Object.keys((await manifestOf(root)).sourceState.moodle.restriction.scopes).sort(),
    ["recent_announcements", "recent_course_updates"]);
  await attempt(root, T0 + 200, { moodle: "excluded_error" }, { outcome: "stopped" });
  assert.equal(Object.keys((await manifestOf(root)).sourceState.moodle.restriction.scopes).length, MOODLE.length);
});

// ------------------------------------------------------------------ REV7 P1-1 writer recovery observation

test("#181 REV7 P1-1: a writer recovery observation blocks attempts and downgrades readers until a reset", async (t) => {
  const { root } = fixture(t);
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  await attempt(root, T0 + 10, { moodle: "verified" }, { candidate: dummyCandidate(root, evidenceAll(T0 + 20)) });
  const before = await manifestOf(root);
  const [first, second] = await Promise.all([
    recordWriterRecoveryObservation(root, { nowUnix: T0 + 100, waitMs: 3_000 }),
    recordWriterRecoveryObservation(root, { nowUnix: T0 + 101, waitMs: 3_000 }),
  ]);
  assert.equal([first.recorded, second.recorded].filter(Boolean).length, 1, "recorded once under the lock");
  const observed = await manifestOf(root);
  assert.ok([T0 + 100, T0 + 101].includes(observed.operational.writerRecoveryRequiredSinceUnix));
  assert.deepEqual(observed.attempt, before.attempt, "no attempt sequence is issued");
  assert.equal(publicationSourceView(observed).moodle.restriction, "writer_recovery_required");
  await assert.rejects(startPublicationAttempt(root, { boundSources: ["moodle"], nowUnix: T0 + 200 }),
    { code: "publication_writer_recovery_required" });
  await ownerResetPublication(root, { nowUnix: T0 + 300 });
  const reset = await manifestOf(root);
  assert.equal(reset.operational.writerRecoveryRequiredSinceUnix, null);
  await startPublicationAttempt(root, { boundSources: ["moodle"], nowUnix: T0 + 400 });
});

test("#181 REV7: an own pin released without the lock during a retention scan is treated as released", async (t) => {
  const { root } = fixture(t);
  const first = await publishTwo(root);
  const p = publicationPaths(root);
  const sid = newServerInstanceId();
  const pin = path.join(p.pins, `${sid}.9.pin`);
  fs.writeFileSync(pin, first);
  await attempt(root, T0 + 100, { moodle: "verified" }, { candidate: dummyCandidate(root, evidenceAll(T0 + 120)) });
  assert.ok(fs.existsSync(path.join(p.generations, first)), "pinned while the reader holds it");
  const manifest = await manifestOf(root);
  const originalLstat = fs.lstatSync;
  t.after(() => { fs.lstatSync = originalLstat; });
  // the reader closes SQLite and removes its own pin after the scan listed it, before it is read
  fs.lstatSync = (file, ...rest) => {
    if (String(file) === pin && fs.existsSync(pin)) assert.equal(releaseOwnPin(root, sid, "9"), true);
    return originalLstat(file, ...rest);
  };
  const report = await withPublicationLock(root, { deadlineAt: Date.now() + 1_000 }, () => runPublicationRetention(root, manifest));
  fs.lstatSync = originalLstat;
  assert.equal(report.skipped, null);
  assert.equal(fs.existsSync(path.join(p.generations, first)), false, "a released pin no longer protects the copy");
  assert.ok(fs.existsSync(path.join(p.generations, manifest.generation.name)));
});

// ------------------------------------------------------------------ revision 10: bound sources outside the attempt

test("#181 rev10: a bound source outside the attempt (Gmail) is lifted only by newer final-copy evidence", async (t) => {
  const { root } = fixture(t);
  const binding = { ...BINDING, gmail: { mode: "bound", account: `gmail.${"b".repeat(24)}` } };
  await ownerEnablePublication(root, { binding, nowUnix: T0 });
  const withGmail = (atUnix, gmailAt) => ({ ...evidenceAll(atUnix), gmail: { academic_mail_receipts: gmailAt === null ? null : { committedAtUnix: gmailAt } } });
  // old Gmail evidence (before the enable): stays restricted
  await attempt(root, T0 + 10, { moodle: "verified" }, { candidate: dummyCandidate(root, withGmail(T0 + 20, T0 - 5)) });
  assert.equal((await manifestOf(root)).sourceState.gmail.restriction.reason, "publication_reset");
  // missing Gmail evidence: stays restricted
  await attempt(root, T0 + 30, { moodle: "verified" }, { candidate: dummyCandidate(root, withGmail(T0 + 40, null)) });
  assert.notEqual((await manifestOf(root)).sourceState.gmail.restriction, null);
  // newer Gmail evidence in the final copy: lifted although Gmail was not in the attempt
  await attempt(root, T0 + 50, { moodle: "failed" }, { candidate: dummyCandidate(root, withGmail(T0 + 60, T0 + 55)), outcome: "stopped" });
  const manifest = await manifestOf(root);
  assert.equal(manifest.sourceState.gmail.restriction, null);
  assert.equal(manifest.sourceState.moodle.restriction.reason, "refresh_failed", "the failed attempt source is not lifted");
  assert.deepEqual(manifest.attempt.boundSources, ["moodle"]);
});

// ------------------------------------------------------------------ #192 review P1s

test("#192 P1: reset decides under the lock: a revoke that wins the race is never undone", async (t) => {
  const { root } = fixture(t);
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  // revoke holds the lock; reset starts during the hold
  const revoking = ownerRevokePublication(root, { nowUnix: T0 + 1, holdInsideLockMs: 400 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await assert.rejects(ownerResetPublication(root, { nowUnix: T0 + 2, waitMs: 3_000 }), { code: "publication_revoked" });
  await revoking;
  const after = await withPublicationLock(root, { deadlineAt: Date.now() + 1_000 }, () => readPublicationPair(root, { requireEnabled: false }));
  assert.equal(after.authorization.state, "revoked");
  // the other order: reset completes, then revoke
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 + 3 });
  await ownerResetPublication(root, { nowUnix: T0 + 4 });
  await ownerRevokePublication(root, { nowUnix: T0 + 5 });
  const final = await withPublicationLock(root, { deadlineAt: Date.now() + 1_000 }, () => readPublicationPair(root, { requireEnabled: false }));
  assert.equal(final.authorization.state, "revoked");
});

test("#192 P1: reset keeps the current binding after a completed binding change", async (t) => {
  const { root } = fixture(t);
  await ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 });
  const changed = { ...BINDING, calendar: { mode: "disabled", account: null } };
  await ownerEnablePublication(root, { binding: changed, nowUnix: T0 + 1 });
  const reset = await ownerResetPublication(root, { nowUnix: T0 + 2 });
  const { authorization } = await withPublicationLock(root, { deadlineAt: Date.now() + 1_000 }, () => readPublicationPair(root));
  assert.deepEqual(authorization.binding.calendar, { mode: "disabled", account: null });
  assert.equal(reset.bindingSetId, authorization.bindingSetId);
  assert.equal(reset.epoch, 3);
});

function realCandidate(root, bytes, evidence) {
  const staging = path.join(publicationPaths(root).staging, `cand-${randomBytes(4).toString("hex")}.sqlite`);
  fs.writeFileSync(staging, bytes);
  return {
    stagingPath: staging,
    fileSha256: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.length,
    durableFingerprint: "c".repeat(64),
    evidence,
  };
}

test("#192 P1: unchanged is confirmed only for a present, verified final file", async (t) => {
  const { root } = fixture(t);
  const binding = { ...BINDING, gmail: { mode: "bound", account: `gmail.${"b".repeat(24)}` } };
  await ownerEnablePublication(root, { binding, nowUnix: T0 });
  const bytes = randomBytes(256);
  const evidence = (gmailAt) => ({ ...evidenceAll(T0 + 20), gmail: { academic_mail_receipts: { committedAtUnix: gmailAt } } });
  const first = await attempt(root, T0 + 10, { moodle: "verified" }, { candidate: realCandidate(root, bytes, evidence(T0 - 1)) });
  assert.equal(first.publication, "published");
  const published = (await manifestOf(root)).generation;

  // valid unchanged: same name and publication time; Gmail evidence equal to the watermark keeps it
  const same = await attempt(root, T0 + 30, { moodle: "verified" }, { candidate: realCandidate(root, bytes, evidence(T0)) });
  assert.equal(same.publication, "unchanged");
  let manifest = await manifestOf(root);
  assert.deepEqual(manifest.generation, published);
  assert.notEqual(manifest.sourceState.gmail.restriction, null, "equal seconds keep the restriction");

  // the final file disappeared: the verified candidate is published, never "unchanged"
  const file = path.join(publicationPaths(root).generations, published.name);
  fs.rmSync(file);
  const missing = await attempt(root, T0 + 40, { moodle: "verified" }, { candidate: realCandidate(root, bytes, evidence(T0 + 1)) });
  assert.equal(missing.publication, "published");
  manifest = await manifestOf(root);
  assert.notEqual(manifest.generation.name, published.name);
  assert.ok(fs.existsSync(path.join(publicationPaths(root).generations, manifest.generation.name)));
  assert.equal(manifest.sourceState.gmail.restriction, null, "lifted only with a real final copy");

  // the final file is corrupted (same size): replaced as well
  const current = path.join(publicationPaths(root).generations, manifest.generation.name);
  const broken = Buffer.from(bytes);
  broken[0] ^= 0xff;
  fs.writeFileSync(current, broken);
  const corrupt = await attempt(root, T0 + 50, { moodle: "verified" }, { candidate: realCandidate(root, bytes, evidence(T0 + 2)) });
  assert.equal(corrupt.publication, "published");
  assert.notEqual((await manifestOf(root)).generation.name, manifest.generation.name);
});

// ------------------------------------------------------------------ revision 12: verification outside the lock

async function publishedOnce(root, binding = BINDING) {
  await ownerEnablePublication(root, { binding, nowUnix: T0 });
  const bytes = randomBytes(512);
  await attempt(root, T0 + 10, { moodle: "verified" }, { candidate: realCandidate(root, bytes, evidenceAll(T0 + 20)) });
  return bytes;
}

function gate() {
  let open;
  const opened = new Promise((resolve) => { open = resolve; });
  let reached;
  const reachedPromise = new Promise((resolve) => { reached = resolve; });
  return { hook: async () => { reached(); await opened; }, open, reached: reachedPromise };
}

test("#192 rev12: while the final-file check is delayed, the lock stays free for a reader and the owner", async (t) => {
  const { root } = fixture(t);
  const bytes = await publishedOnce(root);
  const g = gate();
  const identity = await startPublicationAttempt(root, { boundSources: ["moodle"], nowUnix: T0 + 30 });
  const committing = commitPublicationAttempt(root, identity, {
    outcome: "completed", sources: { moodle: "verified" }, candidate: realCandidate(root, bytes, evidenceAll(T0 + 40)),
    nowUnix: T0 + 31, testHooks: { afterUnchangedPrecheck: g.hook },
  });
  await g.reached;
  const sid = newServerInstanceId();
  const started = Date.now();
  const admitted = await admitPublishedRead({ root, deadlineAt: Date.now() + 2_000, readerBindingSetId: null, sid, rid: "1" });
  assert.ok(Date.now() - started < 1_000, "a reader is admitted while the publisher verifies outside the lock");
  assert.ok(admitted.generation);
  assert.equal(releaseOwnPin(root, sid, "1"), true);
  g.open();
  const result = await committing;
  assert.equal(result.publication, "unchanged", "nothing changed in between: the verified generation is confirmed");
});

test("#192 rev12: an epoch change during the delayed check refuses the commit; no unchanged by old evidence", async (t) => {
  const { root } = fixture(t);
  const bytes = await publishedOnce(root);
  const g = gate();
  const identity = await startPublicationAttempt(root, { boundSources: ["moodle"], nowUnix: T0 + 30 });
  const committing = commitPublicationAttempt(root, identity, {
    outcome: "completed", sources: { moodle: "verified" }, candidate: realCandidate(root, bytes, evidenceAll(T0 + 40)),
    nowUnix: T0 + 31, testHooks: { afterUnchangedPrecheck: g.hook },
  });
  await g.reached;
  const started = Date.now();
  await ownerResetPublication(root, { nowUnix: T0 + 32 });
  assert.ok(Date.now() - started < 1_000, "the owner is not blocked by the verification");
  g.open();
  await assert.rejects(committing, { code: "attempt_finish_rejected" });
  const manifest = await manifestOf(root);
  assert.equal(manifest.generation, null);
  assert.equal(manifest.sourceState.moodle.restriction.reason, "publication_reset");
  assert.deepEqual(fs.readdirSync(publicationPaths(root).staging).filter((name) => name.endsWith(".sqlite")), []);
});

test("#192 rev12: a generation change during the delayed check publishes the candidate instead of unchanged", async (t) => {
  const { root } = fixture(t);
  const bytes = await publishedOnce(root);
  const g = gate();
  const identity = await startPublicationAttempt(root, { boundSources: ["moodle"], nowUnix: T0 + 30 });
  const committing = commitPublicationAttempt(root, identity, {
    outcome: "completed", sources: { moodle: "verified" }, candidate: realCandidate(root, bytes, evidenceAll(T0 + 40)),
    nowUnix: T0 + 31, testHooks: { afterUnchangedPrecheck: g.hook },
  });
  await g.reached;
  // another writer (synthetic) replaces the current generation with a different name, same bytes
  const p = publicationPaths(root);
  const replaced = await withPublicationLock(root, { deadlineAt: Date.now() + 1_000 }, () => {
    const manifest = JSON.parse(fs.readFileSync(p.manifest, "utf8"));
    const name = `gen-${T0 + 25}-abcdef01.sqlite`;
    fs.copyFileSync(path.join(p.generations, manifest.generation.name), path.join(p.generations, name));
    manifest.generation = { ...manifest.generation, name };
    fs.writeFileSync(p.manifest, JSON.stringify(manifest));
    return name;
  });
  g.open();
  const result = await committing;
  assert.equal(result.publication, "published", "the old verification does not confirm a different generation");
  const after = await manifestOf(root);
  assert.notEqual(after.generation.name, replaced);
});

test("#192 rev12: an enable refused under the lock creates no working folders", async (t) => {
  const { root } = fixture(t);
  fs.writeFileSync(path.join(root, "authorization.json"), "{corrupt");
  await assert.rejects(ownerEnablePublication(root, { binding: BINDING, nowUnix: T0 }), { code: "authorization_invalid_full_enable_required" });
  assert.deepEqual(fs.readdirSync(root), ["authorization.json"]);
});

test("#192 rev13: an expired deadline without a candidate finalizes nothing", async (t) => {
  const { root } = fixture(t);
  await publishedOnce(root);
  const before = await manifestOf(root);
  const identity = await startPublicationAttempt(root, { boundSources: ["moodle"], nowUnix: T0 + 30 });
  await assert.rejects(commitPublicationAttempt(root, identity, {
    outcome: "completed", sources: { moodle: "verified" }, nowUnix: T0 + 31, deadlineAt: Date.now() - 100,
  }), { code: "publication_lock_contended" });
  const after = await manifestOf(root);
  assert.equal(after.attempt.outcome, "started", "the attempt is not finalized");
  assert.deepEqual(after.generation, before.generation);
});

test("#192 rev13: a deadline that expires between the precheck and the commit finalizes nothing", async (t) => {
  const { root } = fixture(t);
  const bytes = await publishedOnce(root);
  const before = await manifestOf(root);
  const identity = await startPublicationAttempt(root, { boundSources: ["moodle"], nowUnix: T0 + 30 });
  const candidate = realCandidate(root, bytes, evidenceAll(T0 + 40));
  await assert.rejects(commitPublicationAttempt(root, identity, {
    outcome: "completed", sources: { moodle: "verified" }, candidate, nowUnix: T0 + 31,
    deadlineAt: Date.now() + 400,
    testHooks: { afterUnchangedPrecheck: () => new Promise((resolve) => setTimeout(resolve, 600)) },
  }), { code: "publication_lock_contended" });
  const after = await manifestOf(root);
  assert.equal(after.attempt.outcome, "started");
  assert.deepEqual(after.generation, before.generation, "the published generation is unchanged");
  assert.equal(fs.existsSync(candidate.stagingPath), false, "the candidate is released");
});
