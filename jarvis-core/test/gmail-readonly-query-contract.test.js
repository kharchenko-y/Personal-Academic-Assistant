import assert from "node:assert/strict";
import test from "node:test";
import { buildGmailReadonlyQueryContract } from "../src/academic/gmail-readonly-query-contract.js";

const BASE = Object.freeze({
  queryFamilies: Object.freeze([
    Object.freeze({ id: "vu_academic", query: "from:vu.lt" }),
    Object.freeze({ id: "teams_missed_activity", query: "subject:(Microsoft Teams)" }),
  ]),
  bootstrapLookbackSeconds: 7 * 86_400,
  overlapSeconds: 300,
  maxPagesPerFamily: 3,
  pageSize: 25,
  maxMessagesPerPoll: 50,
  maxRawMessageBytes: 256 * 1024,
  maxBodyChars: 64 * 1024,
  maxMimeParts: 64,
  maxMimeDepth: 8,
});

test("query contract fingerprint is deterministic and excludes poll time", () => {
  const first = buildGmailReadonlyQueryContract(BASE);
  const second = buildGmailReadonlyQueryContract({ ...BASE, queryFamilies: BASE.queryFamilies.map((item) => ({ ...item })) });
  assert.equal(first.queryContractFingerprint, second.queryContractFingerprint);
  assert.match(first.queryContractFingerprint, /^[a-f0-9]{64}$/);
  assert.equal("pollStartedUnix" in first, false);
  assert.equal("previousCheckpointUnix" in first, false);
});

test("completeness-relevant query or bounds change the contract fingerprint", () => {
  const baseline = buildGmailReadonlyQueryContract(BASE).queryContractFingerprint;
  const changedQuery = buildGmailReadonlyQueryContract({
    ...BASE,
    queryFamilies: [{ id: "vu_academic", query: "from:example.invalid" }, BASE.queryFamilies[1]],
  }).queryContractFingerprint;
  const changedPagination = buildGmailReadonlyQueryContract({ ...BASE, maxPagesPerFamily: 4 }).queryContractFingerprint;
  const changedBootstrap = buildGmailReadonlyQueryContract({ ...BASE, bootstrapLookbackSeconds: 6 * 86_400 }).queryContractFingerprint;
  assert.notEqual(changedQuery, baseline);
  assert.notEqual(changedPagination, baseline);
  assert.notEqual(changedBootstrap, baseline);
});

test("query normalization is stable but ordering remains an explicit conservative contract choice", () => {
  const normalized = buildGmailReadonlyQueryContract({
    ...BASE,
    queryFamilies: [
      { id: "vu_academic", query: "  from:vu.lt   has:nouserlabels  " },
      BASE.queryFamilies[1],
    ],
  });
  assert.equal(normalized.queryFamilies[0].query, "from:vu.lt has:nouserlabels");
  const reordered = buildGmailReadonlyQueryContract({ ...BASE, queryFamilies: [...BASE.queryFamilies].reverse() });
  assert.notEqual(reordered.queryContractFingerprint, buildGmailReadonlyQueryContract(BASE).queryContractFingerprint);
});

test("query contract rejects injected time windows, duplicate families and unsafe bounds", () => {
  assert.throws(
    () => buildGmailReadonlyQueryContract({ ...BASE, queryFamilies: [{ id: "vu", query: "from:vu.lt after:1" }] }),
    (error) => error?.code === "invalid_gmail_query_contract",
  );
  assert.throws(
    () => buildGmailReadonlyQueryContract({ ...BASE, queryFamilies: [{ id: "vu", query: "from:a" }, { id: "vu", query: "from:b" }] }),
    (error) => error?.code === "invalid_gmail_query_contract",
  );
  assert.throws(
    () => buildGmailReadonlyQueryContract({ ...BASE, maxMessagesPerPoll: 0 }),
    (error) => error?.code === "invalid_gmail_query_contract",
  );
});
