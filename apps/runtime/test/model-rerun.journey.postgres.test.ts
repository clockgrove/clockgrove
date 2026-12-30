// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 3.1
// test-claim: Owners compare private decisions and Talk previews with audited access and separate
//   costs while preserving world history.
import { encodeProvisioningSource } from "@clockgrove/application";
import { decodeConversationSession } from "@clockgrove/contracts";
import { withPersonalDetailsRule } from "@clockgrove/model-gateway";
import { expect, it, vi } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/model-rerun.journey.postgres.test.ts";

it("previews five private decisions and an alternate Talk alias without changing play", async () => {
  const wake = { type: "choice", label: "full_turn", confidence: 0.91 };
  if (!isNativeWorldOwnerChild()) {
    vi.stubEnv("WAKE_TRIAGE_CONFIG", JSON.stringify({ maxCostMicrousd: 1 }));
    vi.stubEnv(
      "BELIEF_CHECK_SHADOW_CONFIG",
      JSON.stringify({
        policyVersion: "fixture-v1",
        modelAlias: "fixture.belief-check",
        model: "perplexity/pplx-decider-v1.2",
        confidenceThreshold: 6500,
        maxCalls: 1,
        maxCostMicrousd: 100,
        maxBatchMicrousd: 100,
      }),
    );
    vi.stubEnv(
      "NATIVE_WAKE_TRIAGE_SCRIPT",
      JSON.stringify([{ kind: "answer", answer: wake, costUsd: 0.0001 }]),
    );
    try {
      await runNativeWorldOwnerProcess(file, "fixture/reference");
    } finally {
      vi.unstubAllEnvs();
    }
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const actorId = "fixture.keeper";
    const post = (path: string, fields: object) =>
      owner.request(`/v1/runtime/${path}`, { version: 1, ...owner.scope, ...fields });
    const ceiling = (...categories: string[]) =>
      owner.sql(`UPDATE clockgrove.world_memberships
      SET privacy_ceiling = '${JSON.stringify({ version: 1, allowedCategories: ["public_scene", "operator_evidence", ...categories] })}'`);
    await owner.sql(`UPDATE clockgrove.world_memberships SET roles = ARRAY['owner'], grants = grants ||
      ARRAY['runtime:world-observe','runtime:actor-govern','runtime:world-inspect']`);
    await ceiling("conversation", "private_cognition");
    expect(
      (
        await post("actor-documents/change", {
          actorId,
          changeSetId: "private-prompt",
          operations: [
            { op: "create", path: "identity.md", content: "Keeper gathers twilight acorns." },
          ],
        })
      ).status,
    ).toBe(200);
    const { sessionId } = decodeConversationSession(
      (await post("conversations/create", { actorId })).body,
    );
    // Simulate a conversation-class run header at lookup while preserving the actual
    // private model input and encrypted step artifacts produced during dispatch.
    await owner.sql(`CREATE FUNCTION clockgrove.rerun_header() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.prompt_artifact_id := NULL;
        NEW.prompt_privacy_class := 'conversation';
        RETURN NEW;
      END $$;
      CREATE TRIGGER rerun_header BEFORE UPDATE ON clockgrove.agent_runs
      FOR EACH ROW EXECUTE FUNCTION clockgrove.rerun_header()`);
    expect(
      (await post("talk", { sessionId, messageId: "first", text: "fixture:breaker fallback" }))
        .status,
    ).toBe(200);
    const decision = {
      feature: "decision",
      count: 5,
      callId: await owner.sql("SELECT call_id FROM clockgrove.decision_calls"),
    };
    const pack = {
      artifact: owner.world.artifact,
      source: encodeProvisioningSource(owner.world.source),
    };
    const talk = {
      feature: "talk",
      count: 1,
      callId: await owner.sql("SELECT call_id FROM clockgrove.model_calls"),
      alias: "keeper.conversation",
      system: "Edited preview instructions",
    };
    const [{ state }] = (
      await owner.request("/actor-agent", { scope: owner.scope, actorId, op: "triage-requests" })
    ).body as [{ state: string }];
    const rerun = (input: object) => post("model-calls/rerun", input);
    const dispatches = async () => (await owner.request("/test/preview-dispatches", {})).body;
    const budget = async (limitMicrousd: number) =>
      expect((await post("model-calls/rerun-budget", { limitMicrousd })).body).toEqual({
        status: "ok",
        limitMicrousd,
      });
    expect((await rerun(decision)).body).toEqual({ status: "budget_refused" });
    await budget(1);
    expect((await rerun({ ...decision, count: 1 })).body).toEqual({ status: "budget_refused" });
    expect(await owner.sql("SELECT charged_microusd FROM clockgrove.rerun_budgets")).toBe("0");
    await budget(59);
    expect((await rerun(decision)).body).toEqual({ status: "budget_refused" });
    expect(await dispatches()).toEqual([]);
    expect(await owner.sql("SELECT charged_microusd FROM clockgrove.rerun_budgets")).toBe("0");
    await budget(10_000_000);
    await ceiling();
    expect((await rerun(talk)).status).toBe(403);
    const inspection = async () =>
      JSON.parse(
        await owner.sql(`SELECT row_to_json(o) FROM clockgrove.inspection_outcomes o
      WHERE operation='model-calls/rerun' ORDER BY outcome_id DESC LIMIT 1`),
      );
    expect(await inspection()).toMatchObject({
      allowed: false,
      conversation_shown: false,
      page: { withheld: "refused", callIdHash: expect.any(String) },
    });
    await ceiling("conversation");
    expect((await rerun(decision)).status).toBe(403);
    expect(
      await owner.sql(`SELECT r.prompt_privacy_class || ':' || m.input_privacy_class || ':' || a.privacy_class
      FROM clockgrove.model_calls c JOIN clockgrove.agent_runs r USING(tenant_id,run_id) JOIN clockgrove.run_steps m USING(tenant_id,run_id)
      JOIN clockgrove.artifact_references a ON a.tenant_id=c.tenant_id AND a.artifact_id LIKE 'talk-call:%'
      WHERE m.kind='model_attempt' AND m.step::text=c.evidence->>'modelStep'`),
    ).toBe("conversation:private_cognition:private_cognition");
    expect((await rerun(talk)).status).toBe(403);
    await ceiling("conversation", "private_cognition");
    expect(await dispatches()).toEqual([]);
    await owner.sql(`INSERT INTO clockgrove.world_memberships
      (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT p.tenant_id,p.world_id,p.timeline_id,p.space_id,m.principal_id,'costs:'||p.space_id,
        m.persona_id,m.roles,m.grants,m.privacy_ceiling,now()
      FROM clockgrove.timeline_partitions p JOIN clockgrove.world_memberships m USING(tenant_id,world_id,timeline_id)
      WHERE m.principal_id='principal-runtime' ON CONFLICT DO NOTHING`);
    const costs = async (groupBy: string) => {
      const result = await post("model-costs/query", {
        groupBy,
        fromMs: 0,
        toMs: Date.now() + 60_000,
      });
      expect(result.status).toBe(200);
      return result.body;
    };
    const bytes = () =>
      owner.sql(`SELECT jsonb_build_array(
      (SELECT jsonb_agg(e ORDER BY e.partition_id,e.partition_sequence) FROM clockgrove.events e),
      (SELECT jsonb_agg(r ORDER BY r.command_id) FROM clockgrove.command_receipts r),
      (SELECT jsonb_agg(s ORDER BY s.snapshot_id) FROM clockgrove.snapshots s))::text`);
    const before = await bytes();
    const days = await costs("day");
    const sample = {
      answer: { ...wake, confidence: 0.82 },
      model: "decision-preview",
      tokens: { inputTokens: 11, outputTokens: 2 },
      costMicrousd: 12,
      latencyMs: expect.any(Number),
    };
    expect((await rerun(decision)).body).toMatchObject({
      status: "ok",
      original: { answer: wake, costMicrousd: 100 },
      reruns: Array(5).fill(sample),
      frequencies: { full_turn: 5 },
    });
    expect((await rerun(talk)).body).toMatchObject({
      status: "ok",
      original: {
        answer: { reply: [{ text: "Good evening to you." }] },
        model: "fallback-served",
        tokens: { inputTokens: 41, outputTokens: 13 },
        costMicrousd: 13,
        latencyMs: 48,
      },
      reruns: [
        {
          alias: "keeper.conversation",
          answer: { reply: [{ text: "Good day to you." }] },
          model: "talk-preview",
          tokens: { inputTokens: 12, outputTokens: 3 },
          costMicrousd: 108, // Reference route prices 12 input at 4 and 3 output at 20.
          latencyMs: expect.any(Number),
        },
      ],
    });
    expect(await inspection()).toMatchObject({
      allowed: true,
      conversation_shown: true,
      calls: [{ callId: talk.callId, shown: true }],
    });
    expect(await bytes()).toBe(before);
    expect(
      await owner.sql(
        "SELECT string_agg(decision,',' ORDER BY access_id) FROM clockgrove.inspector_accesses WHERE subject='agent-runs'",
      ),
    ).toBe("allow,allow,allow,allow,allow,allow,deny,deny,deny,allow,allow,allow");
    expect(await costs("day")).toEqual(days);
    expect(await costs("world")).toMatchObject({
      byFeature: expect.arrayContaining([
        expect.objectContaining({ feature: "rerun", calls: 6, knownCostMicrousd: 168 }),
      ]),
    });
    await budget(168);
    expect((await rerun(decision)).body).toEqual({ status: "budget_refused" });
    await budget(180);
    expect(
      (await rerun({ ...decision, count: 1, alias: "fixture.belief-check" })).body,
    ).toMatchObject({
      status: "ok",
      reruns: [{ ...sample, alias: "fixture.belief-check" }],
    });
    await budget(192);
    expect(
      (
        await rerun({
          ...decision,
          pack,
          count: 1,
          alias: "fixture.belief-check",
          system: "Select the best wake.",
        })
      ).body,
    ).toMatchObject({
      status: "ok",
      requestDiff: {
        alias: { before: "wake.triage", after: "fixture.belief-check" },
        system: {
          before: expect.stringContaining("Judge this wake"),
          after: "Select the best wake.",
        },
      },
      reruns: [{ ...sample, alias: "fixture.belief-check" }],
    });
    expect(await bytes()).toBe(before);
    await budget(10_000_000);
    await owner.sql(`INSERT INTO clockgrove.inspector_accesses (tenant_id,principal_id,world_id,timeline_id,space_id,decision,reason_code,subject)
      SELECT '${owner.scope.tenantId}', 'principal-runtime', '${owner.scope.worldId}', '${owner.scope.timelineId}', 'fixture-rate-limit', 'allow','served','client-view' FROM generate_series(1,300)`);
    expect((await rerun(decision)).status).toBe(429);
    expect((await rerun(talk)).status).toBe(429);
    expect(
      await owner.sql(`SELECT count(*) FROM clockgrove.inspector_accesses
      WHERE subject='agent-runs' AND entry_id='rerun' AND decision='deny' AND reason_code='rate-limited'`),
    ).toBe("2");
    expect(await dispatches()).toEqual([
      ...Array(5).fill({ state, model: "perplexity/pplx-decider-v1.3" }),
      withPersonalDetailsRule(talk.system),
      { state, model: "perplexity/pplx-decider-v1.2" },
      { state, model: "perplexity/pplx-decider-v1.2" },
    ]);
    await owner.sql(
      "DELETE FROM clockgrove.inspector_accesses WHERE subject='client-view' AND space_id='fixture-rate-limit'",
    );
    expect((await post("conversations/delete", { sessionId })).status).toBe(200);
    expect((await rerun(decision)).body).toEqual({ status: "unavailable" });
  });
}, 60_000);
