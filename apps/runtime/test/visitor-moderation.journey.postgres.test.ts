// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: Review labelled visitor speech and enforce only a human owner's journaled actions
import { AuthorizationRefusedError, decodeForkRequest } from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlTimelineForks,
  PostgreSqlVisitorModeration,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { recordCommittedRuleFirings } from "../src/rule-firings.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("delivers every labelled harassment line and enforces only journaled human decisions", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, authorization, target, route, identity, sql } = await visitorFixture(fixture);
    const { tenantId, worldId } = target;
    const alice = {
      principalId: decodeOpaqueId("alice", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
    };
    const bob = {
      principalId: decodeOpaqueId("bob", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("bob-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("bob-persona", "WorldPersonaId"),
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
      VALUES ('${tenantId}','alice'),('${tenantId}','bob'),('${tenantId}','operator');
      INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',roles,grants,privacy_ceiling,now()
      FROM clockgrove.world_memberships WHERE principal_id='reader'
      UNION ALL
      SELECT tenant_id,world_id,timeline_id,space_id,'bob','bob-member','bob-persona',roles,grants,privacy_ceiling,now()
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
      await submit("bob-join", undefined, null, bob);
      const beforeFork = await say("before-fork", "We are in the hall.");
      const cut = beforeFork.events[0]!.partitionSequence;
      const grants = ["runtime:world-command", "runtime:world-author"];
      const privacyCeiling = {
        version: 1,
        allowedCategories: ["public_scene", "private_cognition"],
      };
      await sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-command','runtime:world-author'],
        privacy_ceiling='${JSON.stringify(privacyCeiling)}' WHERE principal_id='reader'`);
      const artifacts = new PostgreSqlArtifactStore(client);
      for (let remaining = cut; remaining > 0n; remaining--) {
        const pass = await recordCommittedRuleFirings(
          client,
          artifacts,
          { scope: { ...target, ...route }, partitionSequence: cut },
          { submit: () => Promise.reject(new Error("unexpected rule command")) },
          false,
        );
        if (!pass.continue) break;
      }
      const member = {
        version: 1,
        tenantId,
        worldId,
        spaceId: route.spaceId,
        ...identity,
        ...testPlayerCaller,
        roles: ["member"],
        grants,
        correlationId: "review",
        requestId: "review",
        codeVersion: "test",
        protocolVersion: 1,
      };
      const { branchTimelineId } = await new PostgreSqlTimelineForks(client, { artifacts }).fork(
        constructTrustedExecutionContext({
          ...member,
          timelineId: target.timelineId,
          privacyCeiling,
        }),
        decodeForkRequest({
          version: 1,
          tenantId,
          worldId,
          parentTimelineId: target.timelineId,
          forkRequestId: "review",
        }),
      );
      const timelineId = decodeOpaqueId(branchTimelineId, "TimelineId");
      await new PostgreSqlBranchTimelines(client, { artifacts, decodeResource }).materialize(
        constructTrustedExecutionContext({
          ...member,
          timelineId,
          privacyCeiling: authorization.privacyCeiling,
        }),
        { tenantId, worldId, timelineId, partitionId: route.partitionId },
      );
      await say("after-fork", "Only on live.");
      await submit(
        "preview",
        { text: "Alice is an idiot." },
        null,
        identity,
        "visitor.say",
        timelineId,
      );
      expect((await queue()).at(-1)).toMatchObject({
        text: "Alice is an idiot.",
        flagged: true,
        context: [
          "points and laughs at the idiot",
          "Nobody wants you here, Alice.",
          "We are in the hall.",
        ],
      });
      await submit("suffix", { text: "Alice, loser." }, null, identity, "visitor.say", timelineId);
      expect((await queue()).at(-1)?.context).toEqual([
        "Nobody wants you here, Alice.",
        "We are in the hall.",
        "Alice is an idiot.",
      ]);
      await sql(
        "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe'] WHERE principal_id='alice'",
      );
      await say("named", "Alice is an idiot.");
      const named = (await queue()).at(-1)!;
      expect(named.targets).toEqual(["alice"]);
      expect((await moderation.notices(recipient, worldId)).at(-1)).toMatchObject({
        kind: "flagged",
        eventId: named.eventId,
      });
      expect(
        await moderation.notices({ ...authorization, principalId: bob.principalId }, worldId),
      ).toEqual([]);
      await sql(
        "UPDATE clockgrove.world_memberships SET revoked_at=now() WHERE principal_id='alice'",
      );
      expect(await moderation.notices(recipient, worldId)).toEqual([]);
      const restricted = decodePrivacyCeiling({
        version: 1,
        allowedCategories: ["operator_evidence", "conversation"],
      });
      expect(await moderation.queue({ ...owner, privacyCeiling: restricted }, worldId)).toEqual([]);
      const setCeiling = (ceiling: typeof restricted) =>
        sql(
          `UPDATE clockgrove.world_memberships SET privacy_ceiling='${JSON.stringify(ceiling)}' WHERE principal_id='operator'`,
        );
      await setCeiling(restricted);
      expect(await queue()).toEqual([]);
      await setCeiling(owner.privacyCeiling);
      const act = (id: string) => moderation.act(owner, worldId, id, "warn");
      await expect(act(manual!.id)).rejects.toMatchObject({ code: "42501" });
      await expect(
        moderation.act({ ...owner, callerKind: "service" }, worldId, lines[0]!.id, "warn"),
      ).rejects.toBeInstanceOf(AuthorizationRefusedError);
      await expect(moderation.act(recipient, worldId, lines[0]!.id, "warn")).rejects.toMatchObject({
        code: "42501",
      });
      for (const denied of [
        { ...owner, callerKind: "service" },
        { ...owner, authentication: { method: "system" } },
      ] as const) {
        await expect(
          withClientTransaction(client, { authorization: denied }, () =>
            client.query("SELECT clockgrove.act_on_visitor_flag($1,$2,$3,'warn')", [
              tenantId,
              worldId,
              lines[0]!.id,
            ]),
          ),
        ).rejects.toMatchObject({ code: "42501" });
      }
      await act(lines[0]!.id);
      expect(await moderation.notices(authorization, worldId)).toMatchObject([
        { kind: "warn", eventId: lines[0]!.eventId },
      ]);
      await say("after-warning", "Sorry.");
      await moderation.act(owner, worldId, lines[1]!.id, "mute");
      await expect(say("muted", "Still here")).rejects.toBeInstanceOf(AuthorizationRefusedError);
      await moderation.act(owner, worldId, lines[2]!.id, "remove");
      expect(await moderation.notices(authorization, worldId)).toEqual([]);
      await expect(submit("rejoin")).rejects.toBeInstanceOf(AuthorizationRefusedError);
      expect((await queue()).slice(1, 4)).toMatchObject(
        ["warn", "mute", "remove"].map((action) => ({ action, moderator: "operator" })),
      );
      // Only who stands in the room hears what is said there, whatever a room is called.
      const heardIn = async (spaceId: string) => {
        const said = `jsonb_build_object('principal_id','alice','payload',
          jsonb_set(e.payload,'{spaceId}','"${spaceId}"'))`;
        const told = await sql(`BEGIN;
          CREATE TABLE said (LIKE clockgrove.events);
          CREATE TRIGGER said AFTER INSERT ON said FOR EACH ROW
            EXECUTE FUNCTION clockgrove.review_visitor_speech();
          INSERT INTO said SELECT (jsonb_populate_record(e, ${said})).* FROM clockgrove.events e
            WHERE event_id='before:event:0';
          SELECT targets FROM clockgrove.visitor_reviews WHERE event_id='before:event:0';
          ROLLBACK;`);
        return /\{.*\}/u.exec(told)?.[0];
      };
      expect(await heardIn("beacon.hall")).toBe("{bob}");
      expect(await heardIn("string")).toBe("{}");
    });
  });
});
