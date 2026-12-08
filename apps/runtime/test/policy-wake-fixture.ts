import { readFile } from "node:fs/promises";
import {
  type DocumentChangeReceipt,
  decodeBrowserScope,
  decodeConversationSession,
  decodeOpaqueId,
  type SimTimeMs,
} from "@clockgrove/contracts";
import { PostgreSqlPolicyBindings } from "@clockgrove/persistence";
import { expect } from "vitest";
import { type DatabaseFixture, truthOf } from "./world-fixture.js";
import type { NativeWorldOwner } from "./world-owner/native-harness.js";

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
