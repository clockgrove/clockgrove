import { type BeliefCheckShadowRecord, beliefCheckShadowReport } from "@clockgrove/application";
import { ScriptedDecider, type ScriptedDecisionStep } from "@clockgrove/model-gateway";
import { expect, it, vi } from "vitest";
import { recordBeliefChecks } from "../../src/belief-check-shadow.js";
import { composePrivateArtifactStore } from "../../src/cloudflare-entry.js";
import { advanceCommand } from "../world-fixture.js";
import {
  inspectNativeWorldOwner,
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "../world-owner/native-harness.js";

const FILE = "apps/runtime/test/decision-evidence/belief-check.postgres.test.ts";

async function settle(owner: NativeWorldOwner) {
  // Rule commits can change the revision used by the next meal.
  const rules = await owner.request(`/scene/rule-passes?${new URLSearchParams(owner.scope)}`, null);
  expect(rules.status, JSON.stringify(rules.body)).toBe(200);
  expect(rules.body).toEqual({ settled: true });
  await settlePerception(owner);
}

async function settlePerception(owner: NativeWorldOwner) {
  const query = new URLSearchParams(owner.scope);
  expect((await owner.request(`/scene/perception-passes?${query}`, null)).status).toBe(200);
}

const traceId = "fedcba98765432100123456789abcdef";
const traceparent = `00-${traceId}-1234567890abcdef-01`;

async function expectPasses(
  owner: NativeWorldOwner,
  id: string,
  trace: string,
  outcome: "succeeded" | "failed",
) {
  const query = new URLSearchParams(owner.scope);
  await owner.request(`/scene/rule-passes?${query}`, null);
  for (const kind of ["perception", "rule"]) {
    const lines = () =>
      owner
        .logs()
        .filter(
          (line) =>
            line.includes(`event: '${kind}_pass_${outcome}'`) &&
            line.includes(`commandId: '${id}'`) &&
            line.includes(`traceId: '${trace}'`),
        );
    await expect.poll(lines, { timeout: 30_000 }).toHaveLength(1);
    expect(lines()[0]).toContain(`outcome: '${outcome}'`);
    expect(lines()[0]).toMatch(/durationMs: [0-9]+/u);
    expect(lines()[0]).not.toMatch(/fixture[.](keeper|snack-dish)|prompt|playerText/u);
  }
}

async function traceFallbacks(owner: NativeWorldOwner) {
  const query = new URLSearchParams(owner.scope);
  await owner.request(`/scene/perception-fault?${query}&on=true`, null);
  await owner.request(`/scene/rule-fault?${query}&on=true&stage=pass`, null);
  const at = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
  const command = advanceCommand(owner.world, "trace-fault", at + 1n, null);
  const ids = new Set([traceId]);
  for (const header of [
    {},
    ...[
      traceparent.toUpperCase(),
      traceparent.replace(/^00/u, "01"),
      traceparent.replace(traceId, "0".repeat(32)),
      traceparent.replace("1234567890abcdef", "0".repeat(16)),
      `${traceparent}-ff`,
    ].map((traceparent) => ({ traceparent })),
  ]) {
    const response = await owner.submit(command, {}, undefined, header);
    expect(response.status).toBe(200);
    expect(response.traceresponse).toMatch(/^00-(?!0{32})[a-f0-9]{32}-(?!0{16})[a-f0-9]{16}-00$/u);
    const id = response.traceresponse!.split("-")[1]!;
    expect(ids.has(id)).toBe(false);
    ids.add(id);
    if (ids.size === 2) {
      await settlePerception(owner);
      await expectPasses(owner, command.commandId, id, "failed");
    }
  }
  expect(
    await owner.sql(
      "SELECT trace_id FROM clockgrove.command_receipts WHERE command_id='trace-fault'",
    ),
  ).toBe([...ids][1]);
}

async function meals(owner: NativeWorldOwner, traced = false, recover = false) {
  const recoveryTrace = "1234567890abcdef1234567890abcdef";
  const query = new URLSearchParams(owner.scope);
  let ordinal = 0;
  const eat = async (quantity: number) =>
    owner.submit(
      {
        ...advanceCommand(
          owner.world,
          `meal-${ordinal++}`,
          0n,
          BigInt(await owner.sql("SELECT revision::text FROM clockgrove.partition_states")),
        ),
        type: "resource.consume",
        payload: {
          schemaVersion: 1,
          consumerId: "fixture.keeper",
          objectId: "fixture.snack-dish",
          kind: "food",
          quantity,
        },
      },
      {},
      undefined,
      recover
        ? { traceparent: traceparent.replace(traceId, recoveryTrace) }
        : traced
          ? { traceparent }
          : undefined,
    );
  let at = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
  let meal = await eat(1);
  for (let step = 0; meal.status !== 200 && step < 20; step += 1) {
    at += 21_600_000n;
    const advanced = await owner.submit(
      advanceCommand(owner.world, `before-meal-${step}`, at, null),
    );
    expect(advanced.status, JSON.stringify(advanced.body)).toBe(200);
    await settle(owner);
    meal = await eat(1);
  }
  expect(meal.status, JSON.stringify(meal.body)).toBe(200);
  await settle(owner);
  if (recover) await owner.request(`/scene/perception-fault?${query}&on=true`, null);
  let emptied = await eat(8);
  for (let quantity = 7; emptied.status !== 200 && quantity > 0; quantity -= 1)
    emptied = await eat(quantity);
  expect(emptied.status, JSON.stringify(emptied.body)).toBe(200);
  await settle(owner);
  if (recover) {
    await owner.request(`/scene/perception-fault?${query}&on=false`, null);
    const call = `native-belief-check-called ${recoveryTrace} meal-${ordinal - 1}`;
    expect(owner.logs().some((line) => line.includes(call))).toBe(false);
    await advancePastMeal(owner);
    await expect.poll(() => owner.logs().filter((line) => line.includes(call))).toHaveLength(1);
  }
  if (traced) {
    const id = `meal-${ordinal - 1}`;
    expect(emptied.traceresponse).toMatch(
      new RegExp(`^00-${traceId}-(?!0{16})[a-f0-9]{16}-01$`, "u"),
    );
    expect(
      await owner.sql(`SELECT trace_id FROM clockgrove.command_receipts WHERE command_id='${id}'`),
    ).toBe(traceId);
    await expectPasses(owner, id, traceId, "succeeded");
    const answers = owner
      .logs()
      .filter(
        (line) =>
          line.includes("world_command_answered") &&
          line.includes(`commandId: '${id}'`) &&
          line.includes(`traceId: '${traceId}'`),
      );
    expect(answers).toHaveLength(1);
    expect(answers[0]).toContain(`correlationId: 'correlation-${id}'`);
    expect(answers[0]).not.toMatch(/fixture[.](keeper|snack-dish)|prompt|playerText/u);
    await expect
      .poll(() => owner.logs().filter((line) => line.includes("native-belief-check-called")), {
        timeout: 30_000,
      })
      .toEqual([expect.stringContaining(`native-belief-check-called ${traceId} ${id}`)]);
  }
  return stateAndBeliefs(owner);
}

async function stateAndBeliefs(owner: NativeWorldOwner) {
  return {
    state: (await inspectNativeWorldOwner(owner)).partition.document,
    stateHash: await owner.sql("SELECT state_hash FROM clockgrove.partition_states"),
    beliefs: await owner.sql(
      `SELECT json_agg(payload ORDER BY actor_id, payload->>'beliefId', (payload->>'revision')::int)
         FROM clockgrove.cognitive_events WHERE event_type = 'BeliefRevised'`,
    ),
  };
}

async function advancePastMeal(owner: NativeWorldOwner) {
  const at = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
  const command = advanceCommand(owner.world, "after-meal", at + 1n, null);
  expect((await owner.submit(command)).status).toBe(200);
  await settle(owner);
  return stateAndBeliefs(owner);
}

const evidence = async (owner: NativeWorldOwner): Promise<BeliefCheckShadowRecord[]> =>
  JSON.parse(
    await owner.sql(
      `SELECT coalesce(json_agg(payload ORDER BY partition_sequence), '[]') FROM clockgrove.events
        WHERE event_type = 'DecisionShadowRecorded' AND payload->>'pointId' = 'belief-check'
          AND privacy_class = 'operator_evidence'`,
    ),
  );

it.skipIf(isNativeWorldOwnerChild())(
  "runs belief checks in the native owner",
  async () => {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference");
  },
  120_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "journals the Choice and Boolean while keeping the same beliefs and replayed state with shadow off or on",
  async () => {
    const script: ScriptedDecisionStep = {
      kind: "answer",
      answer: { type: "choice", label: "contradicts", confidence: 0.9 },
      answers: { novel: { type: "boolean", label: "true", confidence: 0.9 } },
      costUsd: 0.000028,
    };
    vi.stubEnv("BELIEF_CHECK_SHADOW_CONFIG", undefined);
    vi.stubEnv("NATIVE_BELIEF_CHECK_SHADOW_SCRIPT", JSON.stringify(script));
    try {
      await withNativeWorldOwner(
        async (owner) => {
          const calls = () =>
            owner.logs().filter((line) => line.includes("native-belief-check-called"));
          const baseline = await meals(owner);
          expect(baseline.beliefs).toContain('"evidence": "contradicts"');
          const advanced = await advancePastMeal(owner);
          expect(await evidence(owner)).toEqual([]);
          expect(calls()).toEqual([]);

          vi.stubEnv(
            "BELIEF_CHECK_SHADOW_CONFIG",
            JSON.stringify({
              policyVersion: "fixture-v1",
              modelAlias: "fixture.belief-check",
              model: "perplexity/pplx-decider-v1.2",
              confidenceThreshold: 6500,
              maxCalls: 2,
              maxCostMicrousd: 100,
              maxBatchMicrousd: 200,
            }),
          );
          await owner.reset();
          expect(await meals(owner, true)).toEqual(baseline);
          await expect
            .poll(
              async () => ({
                count: (await evidence(owner)).length,
                calls: calls().length,
                errors: owner.logs().filter((line) => line.includes("belief_check_shadow_failed")),
              }),
              { timeout: 30_000 },
            )
            .toEqual({ count: 1, calls: 1, errors: [] });
          const records = await evidence(owner);
          const unavailable = new ScriptedDecider({});
          const route = JSON.parse(
            await owner.sql(
              `SELECT json_build_object('partitionId', partition_id, 'streamId', stream_id)
             FROM clockgrove.events WHERE event_type='DecisionShadowRecorded'
             AND payload->>'pointId'='belief-check'`,
            ),
          );
          await expect(
            recordBeliefChecks(
              owner.withSqlClient,
              { BELIEF_CHECK_SHADOW_CONFIG: process.env.BELIEF_CHECK_SHADOW_CONFIG! },
              { ...owner.scope, ...route },
              records,
              (client) => composePrivateArtifactStore({}, client),
              unavailable,
            ),
          ).rejects.toThrow("private artifact keyring unavailable");
          expect(unavailable.calls).toEqual([]);
          expect(records[0]).toMatchObject({
            objectId: "fixture.keeper",
            features: {
              sourceEventType: "resource.consumed",
              relation: "relieves-hunger",
              resourceKind: "food",
              quantityAfter: 0,
              previousEvidence: "supports",
            },
            baseline: { choice: "contradicts", novel: true },
            shadow: { status: "picked", choice: "contradicts", novel: true, confidenceBp: 9000 },
            costMicrousd: 28,
            latencyMs: expect.any(Number),
          });
          expect(beliefCheckShadowReport(records).points[0]).toMatchObject({
            decisions: 1,
            picked: 1,
            agreementRate: 1,
            noveltyAgreementRate: 1,
            costMicrousd: 28,
          });
          expect(calls()).toHaveLength(1);
          expect(await advancePastMeal(owner)).toEqual(advanced);
          await owner.replace(true);
          expect(await stateAndBeliefs(owner)).toEqual(advanced);
          expect(await evidence(owner)).toEqual(records);
          expect(calls()).toHaveLength(1);
          await traceFallbacks(owner);
          await owner.sql(`UPDATE clockgrove.world_memberships SET roles=ARRAY['owner'],
            grants=grants || ARRAY['runtime:world-inspect','runtime:world-observe'],
            privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence","conversation","private_cognition"]}'
            WHERE principal_id='principal-runtime'`);
          const scope = { version: 1, ...owner.scope };
          expect(
            (
              await owner.request("/v1/runtime/model-calls/rerun-budget", {
                ...scope,
                limitMicrousd: 60,
              })
            ).status,
          ).toBe(200);
          expect(
            (
              await owner.request("/v1/runtime/model-calls/rerun", {
                ...scope,
                feature: "decision",
                count: 5,
                callId: await owner.sql("SELECT call_id FROM clockgrove.decision_calls"),
              })
            ).body,
          ).toMatchObject({
            status: "ok",
            frequencies: { contradicts: 5 },
            namedFrequencies: { novel: { true: 3, false: 2 } },
            reruns: ["true", "false", "true", "false", "true"].map((label) => ({
              answers: { novel: { label, confidence: 0.76 } },
            })),
          });
          await owner.reset();
          expect(await meals(owner, false, true)).toEqual(advanced);
        },
        { ruleExecution: "on" },
      );
    } finally {
      vi.unstubAllEnvs();
    }
  },
  90_000,
);
