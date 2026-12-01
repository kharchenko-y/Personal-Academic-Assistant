import assert from "node:assert/strict";
import test from "node:test";

import {
  MORNING_SHADOW_MATERIALIZATION_FAILURE_VERSION,
  MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN,
  MorningShadowMaterializationError,
  buildBoundedLocalMorningShadowReadModel,
} from "../src/academic/morning-shadow-materialization.js";
import {
  MORNING_BRIEF_REASONING_PROJECTION_VERSION,
  buildMorningBriefReasoningProjection,
} from "../src/academic/morning-brief-reasoning-projection.js";

const NOW = 2_000_000_000;
const GENEROUS_BUDGET = Object.freeze({ maxItems: 11, maxContextBytes: 1_000_000 });
const ZERO_BUDGET = Object.freeze({ maxItems: 0, maxContextBytes: 0 });
const TINY_BUDGET = Object.freeze({ maxItems: 1, maxContextBytes: 1 });

test("real Package A materialization passes the exact admitted v5 object into real Package B", () => {
  const projectionInputs = [];
  const { snapshot, projection } = runRealAtoBSeam({
    materializationArgs: admittedMaterializationArgs(),
    payloadBudget: GENEROUS_BUDGET,
    projector: recordingRealProjector(projectionInputs),
  });

  assert.equal(snapshot.version, "morning-shadow-read-model-v5");
  assert.equal(projectionInputs.length, 1);
  assert.strictEqual(projectionInputs[0], snapshot);
  assert.equal(projection.version, MORNING_BRIEF_REASONING_PROJECTION_VERSION);
  assert.equal(projection.generatedAtUnix, snapshot.generatedAtUnix);
  assert.equal(projection.evidence.length, 11);
  assert.equal(projection.sources.length, 4);
});

test("real A to B zero and tiny budgets withhold every payload and never prove absence", () => {
  for (const payloadBudget of [ZERO_BUDGET, TINY_BUDGET]) {
    const projectionInputs = [];
    const { snapshot, projection } = runRealAtoBSeam({
      materializationArgs: admittedMaterializationArgs(),
      payloadBudget,
      projector: recordingRealProjector(projectionInputs),
    });

    assert.equal(projectionInputs.length, 1);
    assert.strictEqual(projectionInputs[0], snapshot);
    assert.equal(projection.evidence.length, 11);
    assert.equal(projection.evidence.every((item) => item.selection.state === "excluded"), true);
    assert.equal(projection.evidence.every((item) => item.payload === null), true);
    assert.equal(projection.evidence.every((item) => item.payloadState === "WITHHELD_BY_CONTEXT_PACK"), true);
    assert.equal(projection.evidence.every((item) => item.epistemic.absence === "NOT_PROVEN"), true);
  }
});

test("real Package A account-id overflow fails closed before Projection is reached", () => {
  let readSessionCalls = 0;
  let projectionCalls = 0;
  const store = {
    createBoundedMorningReadSession() {
      readSessionCalls += 1;
      return fakeBoundedStore();
    },
  };
  const oversizedAccount = "x".repeat(MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxAccountIdUtf8Bytes + 1);

  assert.throws(
    () => runRealAtoBSeam({
      materializationArgs: { store, moodleAccount: oversizedAccount, nowUnix: NOW },
      payloadBudget: ZERO_BUDGET,
      projector(args) {
        projectionCalls += 1;
        return buildMorningBriefReasoningProjection(args);
      },
    }),
    (error) => {
      assert.ok(error instanceof MorningShadowMaterializationError);
      assert.equal(error.failure.version, MORNING_SHADOW_MATERIALIZATION_FAILURE_VERSION);
      assert.equal(error.failure.code, "morning_input_out_of_bounds");
      assert.equal(error.failure.stage, "input");
      assert.equal(error.failure.resource, "account_id_utf8_bytes");
      assert.equal(error.failure.limit, MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxAccountIdUtf8Bytes);
      assert.equal(error.failure.observedLowerBound, MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxAccountIdUtf8Bytes + 1);
      return true;
    },
  );

  assert.equal(readSessionCalls, 0);
  assert.equal(projectionCalls, 0);
});

function runRealAtoBSeam({ materializationArgs, payloadBudget, projector = buildMorningBriefReasoningProjection }) {
  const snapshot = buildBoundedLocalMorningShadowReadModel(materializationArgs);
  const projection = projector({ morningShadowReadModel: snapshot, payloadBudget });
  return { snapshot, projection };
}

function recordingRealProjector(inputs) {
  return (args) => {
    inputs.push(args.morningShadowReadModel);
    return buildMorningBriefReasoningProjection(args);
  };
}

function admittedMaterializationArgs() {
  return {
    store: {
      createBoundedMorningReadSession() {
        return fakeBoundedStore();
      },
    },
    moodleAccount: "moodle-test",
    nowUnix: NOW,
  };
}

function fakeBoundedStore() {
  return {
    databaseReadOnly: true,
    getProjectionScope() {
      return { status: "uninitialized", lastCompleteRunId: null, updatedAt: null };
    },
    getCheckpoint() {
      return null;
    },
    getCurrentEntities() {
      return [];
    },
    getLatestRunForScope() {
      return null;
    },
  };
}
