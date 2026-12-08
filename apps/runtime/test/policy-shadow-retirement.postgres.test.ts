import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import type { LearnedCognition } from "@clockgrove/domain";
import { scoreUtility } from "@clockgrove/kernel";
import {
  PostgreSqlArtifactStore,
  PostgreSqlPolicyShadowRetirement,
  PostgreSqlRunRecorder,
  WebCryptoKeyring,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  DEFAULT_UTILITY,
  food,
  utilityWorld,
  WITH,
} from "../../../packages/kernel/test/decisions.scenario.js";
import { comparePolicyShadow } from "../src/policy-shadow.js";
import {
  ACTOR,
  adoptStayPolicy,
  configurePolicyWake,
  grantPolicyAccess,
  MEMBER,
  seedPolicyAgreements,
} from "./policy-wake-fixture.js";
import {
  isNativeWorldOwnerChild,
  NATIVE_ARTIFACT_KEYRING,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/policy-shadow-retirement.postgres.test.ts";
it("retires only above five percent retained comparisons and preserves the current policy action", async () => {
  if (!isNativeWorldOwnerChild()) {
    process.env.NATIVE_POLICY_SHADOW_SCRIPT = JSON.stringify([
      { kind: "answer", answer: { type: "choice", label: "stay:", confidence: 1 } },
      { kind: "http", status: 503 },
      ...Array.from({ length: 2 }, () => ({
        kind: "answer",
        answer: { type: "choice", label: "seek-food:fixture.snack-dish", confidence: 1 },
      })),
    ]);
    await runNativeWorldOwnerProcess(FILE, "policy-shadow", { prepare: grantPolicyAccess });
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const { configuration, post } = await configurePolicyWake(owner);
    await post("configure", { configuration, policy: { allowModel: true, modelBudget: 32 } });
    await adoptStayPolicy(owner);
    const postWake = (root: string) =>
      post("wake", {
        wake: {
          configurationId: configuration.id,
          causalRoot: root,
          reason: { kind: "heartbeat", heartbeatId: configuration.id },
          evidence: root,
        },
      });
    const wake = async (root: string) => {
      await postWake(root);
      await expect
        .poll(() =>
          owner.sql(
            `SELECT count(*) FROM clockgrove.actor_activations WHERE causal_root='${root}' AND status='completed'`,
          ),
        )
        .toBe("1");
    };
    await wake("first-agreement");
    await seedPolicyAgreements(owner, "first-agreement", 18);
    await wake("failed");
    await wake("boundary");
    expect(await owner.sql("SELECT count(*) FROM clockgrove.actor_policy_retirements")).toBe("0");
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow' AND status='succeeded'",
      ),
    ).toBe("20");
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow' AND status='failed'",
      ),
    ).toBe("1");
    // Interrupt after sealing the evaluation but before claiming its shadow. Recovery writes
    // the comparison in a new run while citing the original evaluation artifact.
    await owner.sql(`CREATE FUNCTION clockgrove.interrupt_shadow_retirement() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN RAISE EXCEPTION 'injected retirement recovery interruption'; END $$;
      CREATE TRIGGER interrupt_shadow_retirement BEFORE INSERT ON clockgrove.run_steps
        FOR EACH ROW WHEN (NEW.kind='policy_shadow')
        EXECUTE FUNCTION clockgrove.interrupt_shadow_retirement();
      CREATE TRIGGER interrupt_shadow_retirement BEFORE INSERT ON clockgrove.command_receipts
        FOR EACH ROW WHEN (NEW.command_id LIKE 'policy-command:%')
        EXECUTE FUNCTION clockgrove.interrupt_shadow_retirement()`);
    const interrupted = await owner.request(
      "/v1/runtime/activations/wake",
      {
        version: 1,
        scope: owner.scope,
        actorId: ACTOR,
        wake: {
          configurationId: configuration.id,
          causalRoot: "over-ceiling",
          reason: { kind: "heartbeat", heartbeatId: configuration.id },
          evidence: "over-ceiling",
        },
      },
      MEMBER,
    );
    expect(interrupted.status).toBe(500);
    expect(interrupted.body).toEqual({ error: "inspection_failed" });
    await expect
      .poll(async () =>
        JSON.parse(
          await owner.sql(`SELECT json_build_object(
      'status', a.status, 'phase', f.phase, 'attempt', f.attempt,
      'evaluations', (SELECT count(*) FROM clockgrove.run_steps step JOIN clockgrove.agent_runs run
        USING(tenant_id,run_id,session_id) WHERE run.input_message_id=a.message_id AND step.kind='policy_evaluation'),
      'shadows', (SELECT count(*) FROM clockgrove.run_steps step JOIN clockgrove.agent_runs run
        USING(tenant_id,run_id,session_id) WHERE run.input_message_id=a.message_id AND step.kind='policy_shadow'))
      FROM clockgrove.actor_activations a JOIN clockgrove.conversation_turn_fibers f
        USING(tenant_id,session_id,message_id) WHERE a.causal_root='over-ceiling'`),
        ),
      )
      .toEqual({
        status: "pending",
        phase: "model_running",
        attempt: 1,
        evaluations: 1,
        shadows: 0,
      });
    await owner.sql(`DROP TRIGGER interrupt_shadow_retirement ON clockgrove.run_steps;
      DROP TRIGGER interrupt_shadow_retirement ON clockgrove.command_receipts`);
    process.env.NATIVE_POLICY_SHADOW_SCRIPT = JSON.stringify([
      {
        kind: "answer",
        answer: { type: "choice", label: "seek-food:fixture.snack-dish", confidence: 1 },
      },
    ]);
    await owner.replace(true);
    await owner.clock.advance(60_001);
    await wake("over-ceiling");
    expect(
      await owner.sql(`SELECT count(*) FROM clockgrove.run_steps evaluation
      JOIN clockgrove.run_steps shadow USING(tenant_id,session_id,input_artifact_id)
      WHERE evaluation.kind='policy_evaluation' AND shadow.kind='policy_shadow'
        AND shadow.outcome_code='disagreeing' AND shadow.run_id<>evaluation.run_id`),
    ).toBe("1");
    expect(
      await owner.sql(
        "SELECT binding_id||':'||principal_id FROM clockgrove.actor_policy_retirements",
      ),
    ).toBe(`wake-binding:system:world:${owner.scope.worldId}`);
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'policy-command:%' AND status='committed'",
      ),
    ).toBe("4");
    const scope = {
      tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
      worldId: decodeOpaqueId(owner.scope.worldId, "WorldId"),
      timelineId: decodeOpaqueId(owner.scope.timelineId, "TimelineId"),
      spaceId: decodeOpaqueId(owner.scope.spaceId, "SpaceId"),
      actorId: decodeOpaqueId(ACTOR, "ObjectId"),
    };
    await Promise.all(
      [0, 1].map(() =>
        owner.withSqlClient((client) =>
          new PostgreSqlPolicyShadowRetirement(client).retireIfDisagreeing(
            scope,
            "wake-binding",
            500,
          ),
        ),
      ),
    );
    expect(await owner.sql("SELECT count(*) FROM clockgrove.actor_policy_retirements")).toBe("1");
    for (const [otherScope, code] of [
      [{ ...scope, actorId: decodeOpaqueId("fixture.dependent", "ObjectId") }, "P0002"],
      [{ ...scope, timelineId: decodeOpaqueId("other-timeline", "TimelineId") }, "P0002"],
      [{ ...scope, worldId: decodeOpaqueId("other-world", "WorldId") }, "42501"],
    ] as const) {
      await expect(
        owner.withSqlClient((client) =>
          new PostgreSqlPolicyShadowRetirement(client).retireIfDisagreeing(
            otherScope,
            "wake-binding",
            500,
          ),
        ),
      ).rejects.toMatchObject({ code });
    }
    await wake("after-retirement");
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND outcome_code='retired'",
      ),
    ).toBe("1");
    expect(
      await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow'"),
    ).toBe("22");
  });
}, 60_000);

it("reconciles retained disagreement before an unsampled wake and fails closed until retirement succeeds", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      prepare: grantPolicyAccess,
    });
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const { configuration, post } = await configurePolicyWake(owner);
    await adoptStayPolicy(owner);
    const wake = (root: string) =>
      post("wake", {
        wake: {
          configurationId: configuration.id,
          causalRoot: root,
          reason: { kind: "heartbeat", heartbeatId: configuration.id },
          evidence: root,
        },
      });
    await wake("retained-comparison");
    await expect
      .poll(() =>
        owner.sql(
          "SELECT count(*) FROM clockgrove.actor_activations WHERE causal_root='retained-comparison' AND status='completed'",
        ),
      )
      .toBe("1");
    expect(
      await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow'"),
    ).toBe("0");
    const scope = {
      ...decodeBrowserScope(owner.scope),
      actorId: decodeOpaqueId(ACTOR, "ObjectId"),
    };
    // Reproduce the committed-comparison / failed-retirement boundary through the real writers.
    await owner.withSqlClient(async (client) => {
      const source = await client.query(`SELECT r.run_id,r.session_id,r.partition_id,r.principal_id,
        e.evaluation_id,e.input_artifact_id FROM clockgrove.agent_runs r
        JOIN clockgrove.run_steps e USING(tenant_id,session_id,run_id)
        WHERE e.kind='policy_evaluation'`);
      const row = source.rows[0] as {
        run_id: string;
        session_id: string;
        partition_id: string;
        principal_id: string;
        evaluation_id: string;
        input_artifact_id: string;
      };
      const runId = "retained-shadow-recovery";
      await client.query(
        `INSERT INTO clockgrove.agent_runs
        (tenant_id,run_id,world_id,timeline_id,partition_id,space_id,session_id,actor_id,principal_id,
         persona_id,activation,input_message_id,root_run_id,model,prompt_version,input_revision,summary)
        SELECT tenant_id,$1,world_id,timeline_id,partition_id,space_id,session_id,actor_id,principal_id,
         persona_id,activation,input_message_id,$1,model,prompt_version,input_revision,'Retained shadow recovery'
        FROM clockgrove.agent_runs WHERE tenant_id=$2 AND run_id=$3`,
        [runId, scope.tenantId, row.run_id],
      );
      const participant = {
        tenantId: scope.tenantId,
        principalId: decodeOpaqueId(row.principal_id, "PrincipalId"),
        privacyCeiling: {
          version: 1 as const,
          allowedCategories: ["conversation", "private_cognition"] as const,
        },
      };
      const locator = {
        ...scope,
        partitionId: decodeOpaqueId(row.partition_id, "PartitionId"),
        artifactId: decodeOpaqueId(`${row.evaluation_id}:shadow`, "ArtifactId"),
      };
      const artifacts = new PostgreSqlArtifactStore(client, {
        keyring: await WebCryptoKeyring.fromJson(NATIVE_ARTIFACT_KEYRING),
      });
      const recorder = new PostgreSqlRunRecorder(client);
      const step = await recorder.claimPolicyShadow(
        participant,
        locator,
        row.session_id,
        runId,
        row.evaluation_id,
        "fixture",
      );
      if (step === undefined) throw new Error("expected fresh shadow claim");
      await recorder.finishPolicyShadow(
        artifacts,
        participant,
        locator,
        row.session_id,
        runId,
        row.evaluation_id,
        step,
        "disagreeing",
        { evaluationId: row.evaluation_id, comparison: "disagreeing" },
        { calls: 1, inputTokens: 1, outputTokens: 1, costMicrousd: 1 },
      );
      await client.query(
        "UPDATE clockgrove.agent_runs SET status='completed' WHERE tenant_id=$1 AND run_id=$2",
        [scope.tenantId, runId],
      );
    });
    await owner.sql(`CREATE FUNCTION clockgrove.fail_retirement() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN RAISE EXCEPTION 'injected retirement failure'; END $$;
      CREATE TRIGGER fail_retirement BEFORE INSERT ON clockgrove.actor_policy_retirements
        FOR EACH ROW EXECUTE FUNCTION clockgrove.fail_retirement()`);
    await expect(
      owner.withSqlClient((client) =>
        new PostgreSqlPolicyShadowRetirement(client).retireIfDisagreeing(
          scope,
          "wake-binding",
          500,
        ),
      ),
    ).rejects.toMatchObject({ code: "P0001" });
    const request = () =>
      owner.request(
        "/v1/runtime/activations/wake",
        {
          version: 1,
          scope: owner.scope,
          actorId: ACTOR,
          wake: {
            configurationId: configuration.id,
            causalRoot: "unsampled-after-failure",
            reason: { kind: "heartbeat", heartbeatId: configuration.id },
            evidence: "after-failure",
          },
        },
        MEMBER,
      );
    expect((await request()).status).toBe(500);
    expect(
      await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation'"),
    ).toBe("1");
    expect(await owner.sql("SELECT count(*) FROM clockgrove.actor_policy_retirements")).toBe("0");
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'policy-command:%' AND status='committed'",
      ),
    ).toBe("1");
    await owner.sql("DROP TRIGGER fail_retirement ON clockgrove.actor_policy_retirements");
    await owner.replace(true);
    await owner.clock.advance(60_001);
    expect((await request()).status).toBe(200);
    await expect
      .poll(() =>
        owner.sql(
          "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND outcome_code='retired'",
        ),
      )
      .toBe("1");
    expect(await owner.sql("SELECT count(*) FROM clockgrove.actor_policy_retirements")).toBe("1");
    expect(
      await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow'"),
    ).toBe("1");
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'policy-command:%' AND status='committed'",
      ),
    ).toBe("1");
  });
}, 60_000);

it.skipIf(isNativeWorldOwnerChild())(
  "keeps an omitted policy action out of retirement while retaining the fresh answer",
  async () => {
    const world = await utilityWorld(
      WITH({
        items: [food("bin", [8000, 0])],
        utility: { ...DEFAULT_UTILITY, perceptionRange: 1500n },
      }),
    );
    const actor = world.state.entities.find((entity) => entity.objectId === "t-weather")!;
    const targetObjectId = decodeOpaqueId("bin", "ObjectId");
    const evaluationId = "policy-evaluation:fixture";
    const learned: LearnedCognition = {
      schemaVersion: 1,
      source: "learned",
      entries: [
        {
          ref: "learned:episode:bin-visit",
          kind: "memory",
          actorId: actor.objectId,
          targetObjectId,
          value: 2500,
          effectiveAt: world.state.simulationTime,
        },
      ],
    };
    const compare = (cognition?: LearnedCognition) => {
      const { trace } = scoreUtility(
        world.state,
        actor,
        world.state.simulationTime,
        world.template.pack.pack.policy,
        evaluationId,
        cognition,
      );
      return comparePolicyShadow(evaluationId, { kind: "seek-food", targetObjectId }, trace, {
        pick: async ({ options }) => ({
          status: "completed",
          model: "fixture",
          confidence: 1,
          label: Object.hasOwn(options, "seek-food:bin") ? "seek-food:bin" : "stay:",
          latencyMs: 1,
          costMicrousd: 1,
        }),
      });
    };
    const omitted = await compare();
    expect(Object.keys(omitted.options)).toEqual(["stay:"]);
    expect(omitted).toMatchObject({
      comparison: "failed",
      failureReason: "policy-action-not-offered",
      outcome: { status: "completed", label: "stay:", costMicrousd: 1 },
    });
    const supplied = await compare(learned);
    expect(Object.keys(supplied.options)).toEqual(["seek-food:bin", "stay:"]);
    expect(supplied.comparison).toBe("agreeing");
  },
);
