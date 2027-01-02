import { readFile } from "node:fs/promises";
import { decodeCanonicalNode } from "@clockgrove/application";
import {
  type BoundPolicyEvaluation,
  type DocumentChangeReceipt,
  decodeBrowserScope,
  decodeConversationSession,
  decodeOpaqueId,
  type SimTimeMs,
} from "@clockgrove/contracts";
import type { ConsolidationPolicy } from "@clockgrove/kernel";
import {
  PostgreSqlArtifactStore,
  PostgreSqlPolicyBindings,
  PostgreSqlRunRecorder,
  WebCryptoKeyring,
} from "@clockgrove/persistence";
import { expect } from "vitest";
import { consolidationStoreFor } from "../src/consolidation.js";
import type { PolicyShadowComparison } from "../src/policy-shadow.js";
import { type DatabaseFixture, truthOf } from "./world-fixture.js";
import {
  NATIVE_ARTIFACT_KEYRING,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
} from "./world-owner/native-harness.js";

export const ACTOR = "fixture.companion";
export const MEMBER = "local-reader-session";

// Probe real admission repeatedly without consuming the votes or budget.
export function probeWakeAdmission(
  owner: NativeWorldOwner,
  actorId: string,
  slot: number,
  time: number,
  policy: ConsolidationPolicy,
) {
  return owner.withSqlClient((client) =>
    consolidationStoreFor(
      { query: (sql, values) => client.query(sql === "COMMIT" ? "ROLLBACK" : sql, values) },
      "local",
    ).openDue(owner.scope, [actorId], slot, time, 1, policy, new AbortController().signal),
  );
}

export async function grantPolicyAccess(fixture: DatabaseFixture) {
  await truthOf(fixture)(`UPDATE clockgrove.world_memberships
    SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe','runtime:world-inspect','runtime:actor-govern','runtime:world-command'])),
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'`);
}

export const triageAnswer = (label: string, confidence = 0.95) => ({
  kind: "answer",
  answer: { type: "choice", label, confidence },
  costUsd: 0.0001,
});

export async function runTriageFixture(
  file: string,
  steps: readonly unknown[],
  dailyBudgetMicrousd = 100000,
) {
  process.env.WAKE_TRIAGE_CONFIG = JSON.stringify({ dailyBudgetMicrousd });
  process.env.NATIVE_WAKE_TRIAGE_SCRIPT = JSON.stringify(steps);
  try {
    await runNativeWorldOwnerProcess(file, "fixture/reference", {
      prepare: grantPolicyAccess,
      timeoutMs: 120000,
    });
  } finally {
    delete process.env.WAKE_TRIAGE_CONFIG;
    delete process.env.NATIVE_WAKE_TRIAGE_SCRIPT;
  }
}

export async function configurePolicyWake(
  owner: NativeWorldOwner,
  input = "Consider the changed world",
  actorId = ACTOR,
  credential = MEMBER,
) {
  const created = await owner.request(
    "/v1/runtime/conversations/create",
    { version: 1, ...owner.scope, actorId },
    credential,
  );
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const sessionId = decodeConversationSession(created.body).sessionId;
  const configuration = {
    id: "policy",
    sessionId,
    kind: "heartbeat",
    nextWakeAt: null,
    intervalMs: null,
    input,
    priority: 1,
    enabled: true,
    compiledRoutine: "policy",
  };
  const request = (op: string, fields: object) =>
    owner.request(
      `/v1/runtime/activations/${op}`,
      { version: 1, scope: owner.scope, actorId, ...fields },
      credential,
    );
  const check = (response: Awaited<ReturnType<typeof request>>) => {
    if (response.status !== 200)
      throw new Error(
        JSON.stringify({ status: response.status, body: response.body, logs: owner.logs() }),
      );
    return response.body;
  };
  const post = async (op: string, fields: object) => check(await request(op, fields));
  await post("configure", { configuration, policy: { allowModel: true, modelBudget: 20 } });
  const requestHeartbeat = (root: string, evidence = root, id = configuration.id) =>
    request("wake", {
      wake: {
        configurationId: id,
        causalRoot: root,
        reason: { kind: "heartbeat", heartbeatId: id },
        evidence,
      },
    });
  const postHeartbeat = async (...args: Parameters<typeof requestHeartbeat>) =>
    check(await requestHeartbeat(...args));
  const wake = async (root: string, evidence = root, id = configuration.id) => {
    const receipt = await postHeartbeat(root, evidence, id);
    await expect
      .poll(() =>
        owner.withSqlClient(async (client) => {
          const result = await client.query(
            "SELECT count(*) FROM clockgrove.actor_activations WHERE causal_root=$1 AND status='completed'",
            [root],
          );
          return (result.rows[0] as { count: string }).count;
        }),
      )
      .toBe("1");
    return receipt;
  };
  const routine = (
    id: string,
    compiledRoutine: "noop" | "escalate",
    input: string,
    condition: string,
  ) =>
    post("configure", {
      configuration: { ...configuration, id, compiledRoutine, input, condition },
      policy: { allowModel: true, modelBudget: 32 },
    });
  return { configuration, post, postHeartbeat, requestHeartbeat, wake, routine };
}

export function governedWakeSkill(owner: NativeWorldOwner, actorId: string) {
  const scope = {
    ...decodeBrowserScope(owner.scope),
    actorId: decodeOpaqueId(actorId, "ObjectId"),
  };
  return {
    async create(path: string, content: string, changeSetId: string) {
      const response = await owner.request("/v1/runtime/actor-documents/change", {
        version: 1,
        ...owner.scope,
        actorId,
        changeSetId,
        operations: [{ op: "create", path, content }],
      });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return (response.body as DocumentChangeReceipt).documents[0]!.documentId;
    },
    adopt(documentId: string, bindingId: string, sourceVersion: number, adoptedAt: bigint) {
      return owner.withSqlClient((client) =>
        new PostgreSqlPolicyBindings(client).adopt({
          scope,
          sourceDocumentId: documentId,
          sourceVersion,
          bindingId,
          adoptedAt: adoptedAt as SimTimeMs,
          grantedCapabilities: ["perception.list"],
        }),
      );
    },
  };
}

export async function staySkillTemplate() {
  const source = await readFile(
    new URL(
      "../../../packages/kernel/test/fixtures/compiled-policy/skills/snack-dish/SKILL.md",
      import.meta.url,
    ),
    "utf8",
  );
  const table = (bands: string[], perceivedTarget?: string) => ({
    schemaVersion: 1,
    inputs: [
      { kind: "need", name: "appetite", feature: "hunger", bands },
      ...(perceivedTarget
        ? [
            {
              kind: "perceived",
              name: "nearby",
              targetObjectId: perceivedTarget,
              bands: ["yes", "no"],
            },
          ]
        : []),
    ],
    rules: bands.map((band) => ({
      when: [
        { field: "appetite", band },
        ...(perceivedTarget ? [{ field: "nearby", band: "yes" }] : []),
      ],
      proposal: { kind: "stay" },
    })),
    fallback: "return-to-cognition",
  });
  return (bands: string[], perceivedTarget?: string) =>
    source.slice(0, source.indexOf("```json")) +
    "```json\n" +
    JSON.stringify(table(bands, perceivedTarget)) +
    "\n```\n";
}

export async function adoptStayPolicy(
  owner: NativeWorldOwner,
  actorId = ACTOR,
  beliefRef?: string,
) {
  const skill = await staySkillTemplate();
  const content = skill(["0", "1", "2", "3"]).replace(
    "- document:fixture-goals@1",
    beliefRef === undefined
      ? "- document:fixture-goals@1"
      : `- belief:${beliefRef.replace(/^learned:/u, "")}`,
  );
  const governed = governedWakeSkill(owner, actorId);
  const documentId = await governed.create("skills/policy/SKILL.md", content, "wake-source");
  const now = BigInt(
    await owner.sql("SELECT simulation_time FROM clockgrove.partition_states LIMIT 1"),
  );
  const adopt = async (bindingId: string, sourceVersion: number, adoptedAt = now) => {
    expect((await governed.adopt(documentId, bindingId, sourceVersion, adoptedAt)).status).toBe(
      "adopted",
    );
  };
  const patch = async (next: string, version: number) => {
    const response = await owner.request("/v1/runtime/actor-documents/change", {
      version: 1,
      ...owner.scope,
      actorId,
      changeSetId: `wake-source-${version}`,
      operations: [
        { op: "patch", path: "skills/policy/SKILL.md", expectedVersion: version, content: next },
      ],
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
  };
  await adopt("wake-binding", 1);
  return { documentId, content, adopt, patch, now, novel: skill(["3"]) };
}

/** Retain sampled comparisons with their real evidence, including recovery in a later run. */
export async function seedPolicyComparisons(
  owner: NativeWorldOwner,
  causalRoot: string,
  history: { kind: "prior-agreements"; count: number } | { kind: "retained-disagreement" },
) {
  await owner.withSqlClient(async (client) => {
    const source = await client.query(
      `SELECT r.run_id,r.session_id,r.partition_id,r.principal_id,e.evaluation_id,e.input_artifact_id,s.output_artifact_id
      FROM clockgrove.agent_runs r JOIN clockgrove.run_steps e USING(tenant_id,session_id,run_id)
      JOIN clockgrove.actor_activations a ON (a.tenant_id,a.session_id,a.message_id)=(r.tenant_id,r.session_id,r.input_message_id)
      LEFT JOIN clockgrove.run_steps s ON (s.tenant_id,s.session_id,s.run_id)=(r.tenant_id,r.session_id,r.run_id)
        AND s.kind='policy_shadow' AND s.input_artifact_id=e.input_artifact_id AND s.outcome_code='agreeing'
      WHERE a.causal_root=$1 AND e.kind='policy_evaluation'`,
      [causalRoot],
    );
    expect(source.rows).toHaveLength(1);
    const sample = source.rows[0] as {
      run_id: string;
      session_id: string;
      partition_id: string;
      principal_id: string;
      evaluation_id: string;
      input_artifact_id: string;
      output_artifact_id: string | null;
    };
    const scope = {
      ...decodeBrowserScope(owner.scope),
      partitionId: decodeOpaqueId(sample.partition_id, "PartitionId"),
    };
    const principal = {
      tenantId: scope.tenantId,
      principalId: decodeOpaqueId(sample.principal_id, "PrincipalId"),
      privacyCeiling: {
        version: 1 as const,
        allowedCategories: ["conversation", "private_cognition"] as const,
      },
    };
    const store = new PostgreSqlArtifactStore(client, {
      keyring: await WebCryptoKeyring.fromJson(NATIVE_ARTIFACT_KEYRING),
    });
    const locator = (id: string) => ({ ...scope, artifactId: decodeOpaqueId(id, "ArtifactId") });
    const read = async (id: string) =>
      decodeCanonicalNode(
        JSON.parse(new TextDecoder().decode((await store.get(principal, locator(id))).bytes))[1],
      );
    const evaluation = (await read(sample.input_artifact_id)) as BoundPolicyEvaluation;
    const comparison = sample.output_artifact_id
      ? ((await read(sample.output_artifact_id)) as PolicyShadowComparison)
      : undefined;
    const agreeing = history.kind === "prior-agreements";
    if (
      agreeing &&
      (comparison?.comparison !== "agreeing" || comparison.outcome?.status !== "completed")
    )
      throw new Error("expected a completed agreement");
    const outcome = comparison?.outcome;
    const usage = outcome
      ? {
          calls: outcome.usage?.calls ?? 1,
          inputTokens: outcome.usage?.inputTokens ?? null,
          outputTokens: outcome.usage?.outputTokens ?? null,
          costMicrousd: outcome.costMicrousd,
        }
      : { calls: 1, inputTokens: 1, outputTokens: 1, costMicrousd: 1 };
    const result = agreeing ? "agreeing" : "disagreeing";
    const writer = new PostgreSqlRunRecorder(client);
    const sessionId = sample.session_id;
    for (let i = 0; i < (agreeing ? history.count : 1); i++) {
      const id = agreeing ? `history-${i}` : "retained-shadow-recovery";
      // A resumed shadow belongs to a later run of the original message. Separate prior
      // comparisons instead belong to distinct messages and have their own sealed evaluation.
      await client.query(
        `INSERT INTO clockgrove.agent_runs
        (tenant_id,run_id,world_id,timeline_id,partition_id,space_id,session_id,actor_id,principal_id,
         persona_id,activation,input_message_id,root_run_id,model,prompt_version,input_revision,summary)
        SELECT tenant_id,$1,world_id,timeline_id,partition_id,space_id,session_id,actor_id,principal_id,
         persona_id,activation,CASE WHEN $4 THEN $1 ELSE input_message_id END,$1,model,prompt_version,input_revision,$5
        FROM clockgrove.agent_runs WHERE tenant_id=$2 AND run_id=$3`,
        [
          id,
          scope.tenantId,
          sample.run_id,
          agreeing,
          agreeing ? "Prior sampled policy wake" : "Retained shadow recovery",
        ],
      );
      const { evaluationId } = agreeing
        ? await writer.recordBoundPolicyEvaluation(
            store,
            principal,
            locator(`policy-input:${id}`),
            sessionId,
            id,
            id,
            evaluation,
          )
        : { evaluationId: sample.evaluation_id };
      const shadow = locator(`${evaluationId}:shadow`);
      const step = await writer.claimPolicyShadow(
        principal,
        shadow,
        sessionId,
        id,
        evaluationId,
        outcome?.model ?? "fixture",
      );
      if (step === undefined) throw new Error("expected a new shadow claim");
      await writer.finishPolicyShadow(
        store,
        principal,
        shadow,
        sessionId,
        id,
        evaluationId,
        step,
        result,
        { ...comparison, evaluationId, comparison: result },
        usage,
      );
      await client.query(
        "UPDATE clockgrove.agent_runs SET status='completed' WHERE tenant_id=$1 AND run_id=$2",
        [scope.tenantId, id],
      );
    }
  });
}
