import { activeManualCommitments } from "./manual-commitments.js";

export function buildLocalManualCommitmentsReadModel({ store, account, nowUnix } = {}) {
  if (!store) throw new TypeError("store is required");
  if (!account || typeof account !== "string") throw new TypeError("manual commitment account is required");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");

  const identity = Object.freeze({
    sourceType: "manual_academic",
    sourceAccount: account,
    scope: "manual_commitments",
  });
  const projection = store.getProjectionScope(identity);
  const checkpoint = store.getCheckpoint(identity);
  const commitments = store.getCurrentEntities({ ...identity, entityType: "manual_commitment" })
    .map((entity) => entity.payload);
  const active = activeManualCommitments(commitments, nowUnix);

  return Object.freeze({
    version: "manual-commitments-read-model-v1",
    identity,
    projection,
    checkpoint,
    status: projection.status,
    commitments: Object.freeze(commitments),
    active,
    required: Object.freeze(active.filter((item) => item.obligation === "required")),
    optional: Object.freeze(active.filter((item) => item.obligation === "optional")),
    unknownObligation: Object.freeze(active.filter((item) => item.obligation === "unknown")),
    limitations: limitationsForProjection(projection),
  });
}

function limitationsForProjection(projection) {
  if (!projection || projection.status === "uninitialized") {
    return Object.freeze([Object.freeze({
      source: "manual_commitments",
      code: "manual_commitments_uninitialized",
      message: "Manual commitments have not been imported; provider absence cannot be used to infer there are no manually confirmed obligations.",
    })]);
  }
  if (projection.status === "stale") {
    return Object.freeze([Object.freeze({
      source: "manual_commitments",
      code: "manual_commitments_stale",
      message: "The last manual commitment source read failed; retained manually confirmed obligations may be out of date.",
    })]);
  }
  return Object.freeze([]);
}
