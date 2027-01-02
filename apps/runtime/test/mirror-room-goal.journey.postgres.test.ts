// test-tier: 1
// test-seconds: 1.8
// test-claim: The installed mirror's explicit goal is available to its own session and absent from
//   the witness's session before any model turn.
// test-reason: Requires a provisioned pack, authorized native operator setup and participant-scoped
//   PostgreSQL reads.

import { createHash } from "node:crypto";
import { decodeConversationSession, decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlActorDocuments, withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { truthOf, withClient } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/mirror-room-goal.journey.postgres.test.ts";
const GOAL = "Preserve the account of what happened to the seal.";

it("installs the mirror's declared goal and keeps it out of the witness's session", async () => {
  if (!isNativeWorldOwnerChild()) {
    return runNativeWorldOwnerProcess(FILE, "mirror-room", {
      prepare: async (fixture) => {
        // Credentials belong to the runtime fixture. The installed pack declares no operator rights.
        await truthOf(fixture)(`
          UPDATE clockgrove.world_memberships SET grants = ARRAY['runtime:world-observe','runtime:actor-govern'],
            privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation","private_cognition"]}'
            WHERE principal_id = 'principal-runtime';
          INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id)
            SELECT tenant_id, 'principal-outsider' FROM clockgrove.world_memberships WHERE principal_id='principal-runtime';
          INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,
            membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
            SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-witness','persona-witness',
              roles,ARRAY['runtime:world-observe'],'{"version":1,"allowedCategories":["public_scene","conversation"]}',now()
              FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'
        `);
      },
    });
  }
  await withNativeWorldOwner(async (owner) => {
    const post = (path: string, fields: object, credential: string) =>
      owner.request(`/v1/runtime/${path}`, { version: 1, ...owner.scope, ...fields }, credential);
    const mirror = "mirror-room.mirror";
    const witness = "mirror-room.witness";
    const operator = "local-reader-session";
    const visitor = "outsider-session-token";
    const setup = { actorId: mirror, initialize: "pack-goals" };
    expect((await post("actor-documents/change", setup, visitor)).status).toBe(403);
    const change = await post("actor-documents/change", setup, operator);
    const sourceHash = createHash("sha256").update(GOAL).digest("hex");
    expect(change.status, JSON.stringify(change.body)).toBe(200);
    expect(change.body).toMatchObject({
      status: "committed",
      documents: [{ path: "goals.md", version: 1, sourceHash }],
    });

    const sessionGoals = async (actorId: string, credential: string, principalId: string) => {
      const opened = await post("conversations/create", { actorId }, credential);
      expect(opened.status, JSON.stringify(opened.body)).toBe(200);
      const session = decodeConversationSession(opened.body);
      expect(session.actorId).toBe(actorId);
      const authorization = {
        tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
        principalId: decodeOpaqueId(principalId, "PrincipalId"),
        privacyCeiling: {
          version: 1 as const,
          allowedCategories: ["public_scene", "conversation"] as const,
        },
      };
      // The same session selector and versioned text reader as actor context assembly, with no model turn.
      return withClient(owner.fixture.environment, (client) =>
        withClientTransaction(client, { authorization }, async () => {
          const documents = new PostgreSqlActorDocuments(client);
          const goals = (
            await documents.candidates(authorization.tenantId, session.sessionId)
          ).filter((d) => d.kind === "goals" && d.state === "active");
          const contents = await documents.contents(authorization.tenantId, goals);
          return goals.map((d) => ({
            path: d.path,
            version: d.version,
            sourceHash: d.sourceHash,
            content: contents.get(`${d.documentId}@${d.version}`),
          }));
        }),
      );
    };
    expect(await sessionGoals(mirror, operator, "principal-runtime")).toEqual([
      { path: "goals.md", version: 1, sourceHash, content: GOAL },
    ]);
    expect(await sessionGoals(witness, visitor, "principal-outsider")).toEqual([]);
    expect(await owner.sql("SELECT count(*) FROM clockgrove.agent_runs")).toBe("0");
  });
});
