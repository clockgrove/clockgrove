// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Installed groups clash on declared facts, with consent, disclosed seeded odds and local news
import { perceivePage, physicalSources, replayVisitorEvent } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { restoreNamedRandomState } from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlPlaceJournal,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { readScenePerceptions } from "../src/scene-perceptions.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("settles a clash after disclosing the odds and tells those in earshot", async () => {
  // Repeat from the same installed streams and facts, independent of the first journal.
  for (const run of ["rows", "live"])
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const {
        sql,
        submit,
        authorization,
        target,
        route,
        identity: reader,
      } = await visitorFixture(fixture, "clash");
      const seen = <T>(read: (client: PostgreSqlClient) => Promise<T>) =>
        withClient(fixture.environment, read);
      const scope = { ...target, partitionId: route.partitionId, spaceId: route.spaceId };
      const read = () =>
        seen(
          async (client) =>
            (await new PostgreSqlWorldOwnerReader(client).hydrate(authorization, scope)).document,
        );
      const watch = (who: typeof reader, request: { after: bigint } | { presence: true }) => {
        const { tenantId, worldId, timelineId } = target;
        const audience = { tenantId, worldId, timelineId, spaceId: route.spaceId };
        const context = constructTrustedExecutionContext({
          version: 1,
          ...audience,
          ...who,
          ...testPlayerCaller,
          roles: ["member"],
          grants: ["runtime:world-command", "runtime:world-observe"],
          privacyCeiling: authorization.privacyCeiling,
          correlationId: "clash",
          requestId: "clash",
          codeVersion: "test",
          protocolVersion: 1,
        });
        const interest = { selection: null, conversation: false, operator: false };
        return seen((client) =>
          readScenePerceptions(
            client,
            new PostgreSqlWorldOwnerReader(client),
            context,
            {
              principalId: who.principalId,
              acknowledgedRevision: null,
              connectionVersion: 1,
              audience: { ...audience, privacyClass: "public_scene", interest },
            },
            { describe: false, cues: [], ...request },
          ),
        );
      };

      const away = {
        principalId: decodeOpaqueId("alice", "PrincipalId"),
        worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
        personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
      };
      await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','alice');
 INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',roles,grants,privacy_ceiling,now()
 FROM clockgrove.world_memberships WHERE principal_id='reader'`);
      await submit("arrive");
      await submit("join", undefined, null, away);
      const walk = async (exit: string) =>
        expect((await submit(exit, exit, (await read()).state.revision, away)).value.status).toBe(
          "committed",
        );
      await walk("north");
      const before = await read();
      const head = BigInt(
        await sql("SELECT covered_head_sequence FROM clockgrove.partition_states"),
      );
      const fight = (id: string, confirmCommandId?: string) =>
        submit(
          confirmCommandId ? "commit-" + id + confirmCommandId : id,
          { action: { kind: "amount-clash", id }, ...(confirmCommandId && { confirmCommandId }) },
          null,
          reader,
          "visitor.commons",
        );
      expect((await fight("protected")).value).toMatchObject({
        status: "refused",
        refusal: { code: "no-harm" },
      });
      expect((await fight("crossing")).value).toMatchObject({
        status: "refused",
        refusal: { code: "confirmation-required", reason: expect.stringContaining("50%") },
      });
      expect((await fight("plain", "crossing")).value.status).toBe("refused");
      expect(await read()).toEqual(before);
      const done =
        run === "rows"
          ? await fight("crossing", "crossing")
          : await seen(async (client) => {
              const journal = new PostgreSqlPlaceJournal(client, { ownerGeneration: 0n });
              return submit(
                "commit-crossingcrossing",
                { action: { kind: "amount-clash", id: "crossing" }, confirmCommandId: "crossing" },
                null,
                reader,
                "visitor.commons",
                undefined,
                journal,
              );
            });
      expect(done.value).toMatchObject({
        status: "committed",
        clash: {
          left: { pressure: 5, protection: 2, quantity: 3, extra: false },
          right: { pressure: 6, protection: 0, quantity: 7, extra: true },
        },
      });
      const after = await read();
      expect(restoreNamedRandomState(after.randomState).clash?.draws).toBe(1n);
      expect(
        after.state.entities.find((e) => e.objectId === "beacon.axe-01")?.resource?.quantity,
      ).toBe(17);
      expect(
        after.state.entities.find((e) => e.objectId === "beacon.hammer")?.resource?.quantity,
      ).toBe(7);
      expect(done.events.reduce(replayVisitorEvent, before.state)).toEqual(after.state);
      const { perceptions } = perceivePage(
        before.state,
        physicalSources(done.events),
        {
          policyVersion: "beacon.witness@1",
          actors: ["beacon.master"],
          modality: "sight",
          modalities: {},
          policy: {
            version: 3,
            access: [],
            attention: [],
            viewers: [],
            subscribers: [],
            occlusions: [],
            modalities: [
              { modality: "sight", range: 20000 },
              { modality: "sound", range: 20000 },
            ],
          },
        },
        { seekingFood: false },
      );
      const sourceEventId = done.events[0]!.eventId;
      expect(perceptions.map(({ draft }) => draft)).toMatchObject([
        {
          type: "PerceptionRecorded",
          actorId: "beacon.master",
          payload: { sourceEventId, modality: "sight", detailLevel: "full" },
        },
        {
          type: "EpisodeRecorded",
          actorId: "beacon.master",
          payload: {
            sourceEventId,
            label: "direct",
            perceptionIds: [perceptions[0]?.draft.eventId],
          },
        },
      ]);
      expect((await watch(reader, { after: head })).frames).toContainEqual(
        expect.objectContaining({
          description: "Two groups clash. The first loses 3 (guard), the second 7 (rider).",
        }),
      );
      await walk("south");
      const text = "Three guards and seven riders lost.";
      await submit("report", { text }, null, reader, "visitor.say");
      const news = (await watch(away, { after: head })).frames;
      expect(news).not.toContainEqual(
        expect.objectContaining({ description: expect.stringContaining("groups clash") }),
      );
      expect(news).toContainEqual(
        expect.objectContaining({ speech: expect.objectContaining({ text }) }),
      );
      expect((await fight("plain")).value).toMatchObject({
        refusal: { reason: expect.stringContaining("No chance draw") },
      });
      expect((await fight("plain", "plain")).value).toMatchObject({
        status: "committed",
        clash: { left: { quantity: 1 }, right: { quantity: 5 } },
      });
      expect((await read()).randomState).toBe(after.randomState);
    });
});
