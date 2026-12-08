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
import {
  PostgreSqlArtifactStore,
  PostgreSqlPolicyBindings,
  PostgreSqlRunRecorder,
  WebCryptoKeyring,
} from "@clockgrove/persistence";
import { expect } from "vitest";
import type { PolicyShadowComparison } from "../src/policy-shadow.js";
import { type DatabaseFixture, truthOf } from "./world-fixture.js";
import { NATIVE_ARTIFACT_KEYRING, type NativeWorldOwner } from "./world-owner/native-harness.js";

export const ACTOR = "fixture.companion";
export const MEMBER = "local-reader-session";

export async function grantPolicyAccess(fixture: DatabaseFixture) {
  await truthOf(fixture)(`UPDATE clockgrove.world_memberships
    SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe','runtime:world-inspect','runtime:actor-govern','runtime:world-command'])),
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'`);
}

export async function configurePolicyWake(
  owner: NativeWorldOwner,
  input = "Consider the changed world",
  actorId = ACTOR,
) {
  const created = await owner.request(
    "/v1/runtime/conversations/create",
    { version: 1, ...owner.scope, actorId },
    MEMBER,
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
  const post = async (op: string, fields: object) => {
    const response = await owner.request(
      `/v1/runtime/activations/${op}`,
      { version: 1, scope: owner.scope, actorId, ...fields },
      MEMBER,
    );
    expect(response.status, JSON.stringify({ body: response.body, logs: owner.logs() })).toBe(200);
    return response.body;
  };
  await post("configure", { configuration, policy: { allowModel: true, modelBudget: 20 } });
  return { configuration, post };
}

export async function adoptStayPolicy(
  owner: NativeWorldOwner,
  actorId = ACTOR,
  beliefRef?: string,
) {
  const source = await readFile(
    new URL(
      "../../../packages/kernel/test/fixtures/compiled-policy/skills/snack-dish/SKILL.md",
      import.meta.url,
    ),
    "utf8",
  );
  const table = (bands: string[]) => ({
    schemaVersion: 1,
    inputs: [{ kind: "need", name: "appetite", feature: "hunger", bands }],
    rules: bands.map((band) => ({
      when: [{ field: "appetite", band }],
      proposal: { kind: "stay" },
    })),
    fallback: "return-to-cognition",
  });
  const skill = (bands: string[]) =>
    source.slice(0, source.indexOf("```json")) +
    "```json\n" +
    JSON.stringify(table(bands)) +
    "\n```\n";
  const content = skill(["0", "1", "2", "3"]).replace(
    "- document:fixture-goals@1",
    beliefRef === undefined
      ? "- document:fixture-goals@1"
      : `- belief:${beliefRef.replace(/^learned:/u, "")}`,
  );
  const changed = await owner.request("/v1/runtime/actor-documents/change", {
    version: 1,
    ...owner.scope,
    actorId,
    changeSetId: "wake-source",
    operations: [{ op: "create", path: "skills/policy/SKILL.md", content }],
  });
  expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  const documentId = (changed.body as DocumentChangeReceipt).documents[0]!.documentId;
  const scope = decodeBrowserScope(owner.scope);
  const now = BigInt(
    await owner.sql("SELECT simulation_time FROM clockgrove.partition_states LIMIT 1"),
  );
  const adopt = async (bindingId: string, sourceVersion: number, adoptedAt = now) => {
    const adopted = await owner.withSqlClient((client) =>
      new PostgreSqlPolicyBindings(client).adopt({
        scope: { ...scope, actorId: decodeOpaqueId(actorId, "ObjectId") },
        bindingId,
        sourceDocumentId: documentId,
        sourceVersion,
        adoptedAt: adoptedAt as SimTimeMs,
        grantedCapabilities: ["perception.list"],
      }),
    );
    expect(adopted.status).toBe("adopted");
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

/** Seed the preceding sampled history through the normal private evidence and run writers. */
export async function seedPolicyAgreements(
  owner: NativeWorldOwner,
  causalRoot: string,
  count: number,
) {
  await owner.withSqlClient(async (client) => {
    const source = await client.query(
      `SELECT r.run_id,r.session_id,r.partition_id,r.principal_id,e.input_artifact_id,s.output_artifact_id
      FROM clockgrove.agent_runs r JOIN clockgrove.run_steps e USING(tenant_id,session_id,run_id)
      JOIN clockgrove.run_steps s USING(tenant_id,session_id,run_id)
      JOIN clockgrove.actor_activations a ON (a.tenant_id,a.session_id,a.message_id)=(r.tenant_id,r.session_id,r.input_message_id)
      WHERE a.causal_root=$1 AND e.kind='policy_evaluation' AND s.kind='policy_shadow'
        AND s.input_artifact_id=e.input_artifact_id AND s.outcome_code='agreeing'`,
      [causalRoot],
    );
    expect(source.rows).toHaveLength(1);
    const sample = source.rows[0] as {
      run_id: string;
      session_id: string;
      partition_id: string;
      principal_id: string;
      input_artifact_id: string;
      output_artifact_id: string;
    };
    const sessionId = sample.session_id;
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
    const agreement = (await read(sample.output_artifact_id)) as PolicyShadowComparison;
    if (agreement.comparison !== "agreeing" || agreement.outcome?.status !== "completed")
      throw new Error("expected a completed agreement");
    const writer = new PostgreSqlRunRecorder(client);
    for (let i = 0; i < count; i++) {
      const id = `history-${i}`;
      await client.query(
        `INSERT INTO clockgrove.agent_runs
        (tenant_id,run_id,world_id,timeline_id,partition_id,space_id,session_id,actor_id,principal_id,
         persona_id,activation,input_message_id,root_run_id,model,prompt_version,input_revision,summary)
        SELECT tenant_id,$1,world_id,timeline_id,partition_id,space_id,session_id,actor_id,principal_id,
         persona_id,activation,$1,$1,model,prompt_version,input_revision,'Prior sampled policy wake'
        FROM clockgrove.agent_runs WHERE tenant_id=$2 AND run_id=$3`,
        [id, scope.tenantId, sample.run_id],
      );
      const receipt = await writer.recordBoundPolicyEvaluation(
        store,
        principal,
        locator(`policy-input:${id}`),
        sessionId,
        id,
        id,
        evaluation,
      );
      const shadow = locator(`${receipt.evaluationId}:shadow`);
      const step = await writer.claimPolicyShadow(
        principal,
        shadow,
        sessionId,
        id,
        receipt.evaluationId,
        agreement.outcome.model,
      );
      if (step === undefined) throw new Error("expected a new shadow claim");
      await writer.finishPolicyShadow(
        store,
        principal,
        shadow,
        sessionId,
        id,
        receipt.evaluationId,
        step,
        "agreeing",
        { ...agreement, evaluationId: receipt.evaluationId },
        {
          calls: agreement.outcome.usage?.calls ?? 1,
          inputTokens: agreement.outcome.usage?.inputTokens ?? null,
          outputTokens: agreement.outcome.usage?.outputTokens ?? null,
          costMicrousd: agreement.outcome.costMicrousd,
        },
      );
      await client.query(
        "UPDATE clockgrove.agent_runs SET status='completed' WHERE tenant_id=$1 AND run_id=$2",
        [scope.tenantId, id],
      );
    }
  });
}
