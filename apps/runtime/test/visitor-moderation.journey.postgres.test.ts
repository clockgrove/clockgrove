import { AuthorizationRefusedError } from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import { PostgreSqlVisitorModeration } from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("delivers every labelled harassment line and enforces only journaled human decisions", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, authorization, target, identity, sql } = await visitorFixture(fixture);
    const { tenantId, worldId } = target;
    const alice = {
      principalId: decodeOpaqueId("alice", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
    };
    const recipient = { ...authorization, principalId: alice.principalId };
    const owner = {
      ...authorization,
      principalId: decodeOpaqueId("operator", "PrincipalId"),
      privacyCeiling: decodePrivacyCeiling({
        version: 1,
        allowedCategories: ["public_scene", "operator_evidence", "conversation"],
      }),
    };
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id)
      VALUES ('${tenantId}','alice'),('${tenantId}','operator');
      INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',roles,grants,privacy_ceiling,now()
      FROM clockgrove.world_memberships WHERE principal_id='reader'
      UNION ALL
      SELECT tenant_id,world_id,timeline_id,space_id,'operator','owner-member','owner-persona',ARRAY['owner'],grants,'${JSON.stringify(owner.privacyCeiling)}'::jsonb,now()
      FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    await submit("join");
    await submit("alice-join", undefined, null, alice);
    const say = (key: string, text: string) => submit(key, { text }, null, identity, "visitor.say");
    await withClient(fixture.environment, async (client) => {
      const moderation = new PostgreSqlVisitorModeration(client);
      const queue = () => moderation.queue(owner, worldId);
      await say("before", "Hello");
      expect(await queue()).toEqual([]);
      await moderation.configure(owner, worldId, []);
      await say("manual", "The lamp is out.");
      expect(await queue()).toMatchObject([{ text: "The lamp is out.", flagged: false }]);
      await moderation.configure(owner, worldId, ["idiot", "loser"]);
      const harassment = [
        { type: "say", text: "Alice is an IDIOT.", flagged: true },
        { type: "whisper", text: "Get out, loser.", flagged: true },
        { type: "emote", text: "points and laughs at the idiot", flagged: true },
        { type: "say", text: "Nobody wants you here, Alice.", flagged: false },
      ];
      for (const { type, text } of harassment) {
        const whisper =
          type === "whisper" ? { recipient: { kind: "persona", personaId: alice.personaId } } : {};
        await submit(
          `line-${type}-${text.length}`,
          { text, ...whisper },
          null,
          identity,
          `visitor.${type}`,
        );
      }
      const [manual, ...lines] = await queue();
      expect(lines).toMatchObject(
        harassment.map(({ text, flagged }) => ({
          speaker: "reader",
          targets: ["alice"],
          text,
          flagged,
          action: null,
          moderator: null,
        })),
      );
      expect(lines[2]!.context).toEqual(["Hello", "The lamp is out.", "Alice is an IDIOT."]);
      expect(await moderation.notices(recipient, worldId)).toMatchObject(
        lines.slice(0, 3).map(({ eventId }) => ({ eventId, kind: "flagged" })),
      );
      expect(await moderation.notices(authorization, worldId)).toEqual([]);
      expect(await moderation.queue(recipient, worldId)).toEqual([]);
      const act = (id: string) => moderation.act(owner, worldId, id, "warn");
      await expect(act(manual!.id)).rejects.toMatchObject({ code: "42501" });
      await expect(
        moderation.act({ ...owner, callerKind: "service" }, worldId, lines[0]!.id, "warn"),
      ).rejects.toBeInstanceOf(AuthorizationRefusedError);
      await expect(moderation.act(recipient, worldId, lines[0]!.id, "warn")).rejects.toMatchObject({
        code: "42501",
      });
      await act(lines[0]!.id);
      expect(await moderation.notices(authorization, worldId)).toMatchObject([
        { kind: "warn", eventId: lines[0]!.eventId },
      ]);
      await say("after-warning", "Sorry.");
      await moderation.act(owner, worldId, lines[1]!.id, "mute");
      await expect(say("muted", "Still here")).rejects.toBeInstanceOf(AuthorizationRefusedError);
      await moderation.act(owner, worldId, lines[2]!.id, "remove");
      await expect(submit("rejoin")).rejects.toBeInstanceOf(AuthorizationRefusedError);
      expect((await queue()).slice(1, 4)).toMatchObject(
        ["warn", "mute", "remove"].map((action) => ({ action, moderator: "operator" })),
      );
    });
  });
});
