import { createHash } from "node:crypto";
import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import { expect } from "vitest";
import { CAPABILITY, seedResearch } from "../../../apps/runtime/test/research-node-fixture.js";
import type { NativeWorldOwner } from "../../../apps/runtime/test/world-owner/native-harness.js";

export async function capturedNorthStarResearch(
  owner: NativeWorldOwner,
  sources: object,
  restart: () => Promise<void> = () => owner.replace(),
  afterResearch?: () => Promise<void>,
) {
  const enabled = await fetch(new URL("/actor-agent", await owner.origin()), {
    method: "POST",
    headers: { authorization: `Bearer ${await owner.token()}`, "content-type": "application/json" },
    body: JSON.stringify({
      scope: owner.scope,
      actorId: "fixture.keeper",
      op: "enable-captured-research",
    }),
  });
  expect(enabled.status).toBe(200);
  const authorization = JSON.parse(
    await owner.sql(
      "SELECT json_build_object('privacy',privacy_ceiling,'grants',grants)::text FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'",
    ),
  ) as { privacy: object; grants: string[] };
  await seedResearch(owner);
  await owner.sql(
    'UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants)),privacy_ceiling=\'{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence","private_cognition"]}\' WHERE principal_id=\'principal-runtime\'',
  );
  await restart();
  const post = (path: string, fields: object) =>
    owner.request(path, { version: 1, ...owner.scope, ...fields });
  const created = await post("/v1/runtime/conversations/create", { actorId: "fixture.keeper" });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const sessionId = decodeConversationSession(created.body).sessionId;
  const input = {
    q: JSON.stringify({ question: "Compare shelter advice with the captured archive", sources }),
  };
  const request = {
    sessionId,
    messageId: "north-star-research",
    text: `fixture:research 1 ${CAPABILITY} ${JSON.stringify(input)}`,
  };
  await post("/v1/runtime/talk", request);
  await expect
    .poll(
      async () =>
        (await post("/v1/runtime/turns/status", { sessionId, messageId: request.messageId })).body,
    )
    .toMatchObject({ phase: "completed" });
  const receipt = decodeTalkReceipt((await post("/v1/runtime/talk", request)).body);
  expect(receipt.reply.text).toContain(
    "Fixture research succeeded: The fixture archive code is ORCHID-42.",
  );
  const effects = await owner.withSqlClient(
    async (client) =>
      (
        await client.query(
          `SELECT i.effect_id, i.call_id, i.arguments_hash, i.actor_id, i.capability_id, i.run_id, a.result_artifact_id, a.disposition
     FROM clockgrove.effect_intents i JOIN clockgrove.effect_attempts a USING(tenant_id,world_id,timeline_id,effect_id)
     JOIN clockgrove.agent_runs r ON r.tenant_id=i.tenant_id AND r.run_id=i.run_id
     WHERE r.session_id=$1`,
          [sessionId],
        )
      ).rows,
  );
  expect(effects).toHaveLength(1);
  const effect = effects[0]! as {
    result_artifact_id: string;
    call_id: string;
    run_id: string;
    effect_id: string;
  };
  expect(effect).toMatchObject({
    actor_id: "fixture.keeper",
    capability_id: CAPABILITY,
    disposition: "succeeded",
    arguments_hash: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
  });
  expect(effect.result_artifact_id).toMatch(/./u);
  expect(receipt.reply.text).toContain(`[tool:${effect.call_id}]`);
  try {
    await afterResearch?.();
  } finally {
    await owner.withSqlClient((client) =>
      client.query(
        "UPDATE clockgrove.world_memberships SET grants=$2::text[],privacy_ceiling=$1::jsonb WHERE principal_id='principal-runtime'",
        [JSON.stringify(authorization.privacy), authorization.grants],
      ),
    );
  }
  return { provenance: "captured" as const, sources, sessionId, receipt, effect };
}
