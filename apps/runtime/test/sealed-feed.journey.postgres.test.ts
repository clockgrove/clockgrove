// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4
// test-claim: Sealed edits leave scene and visitor delivery positions unchanged across resumption.
import { decodeOpaqueId, NO_SCENE_INTEREST } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { PostgreSqlFlashbackReader } from "../src/flashback.js";
import { readVisitorPage } from "../src/guest-perceptions.js";
import { PostgreSqlCausalInspector } from "../src/inspector.js";
import {
  EntitySelectionUnavailableError,
  PostgreSqlEntitySelectionReader,
  PostgreSqlSceneStreamReader,
} from "../src/observation.js";
import { readScenePerceptions } from "../src/scene-perceptions.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("resumes scene and visitor speech without disclosing sealed edits", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "places-rounds");
    const { sql, submit, target, route, identity: finder, authorization } = world;
    const { tenantId, worldId, timelineId } = target;
    const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
    const other = {
      principalId: decodeOpaqueId("alice", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
    };
    const columns =
      "tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at";
    await sql(`INSERT INTO clockgrove_management.principals VALUES ('alice',NULL);
      INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES ('${tenantId}','alice');
      INSERT INTO clockgrove.world_memberships (${columns})
        SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',
          roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    const contextOf = (visitor: typeof finder, roles = ["member"]) =>
      constructTrustedExecutionContext({
        version: 1,
        ...scope,
        ...visitor,
        ...testPlayerCaller,
        roles,
        grants: ["runtime:world-command", "runtime:world-observe"],
        privacyCeiling: authorization.privacyCeiling,
        correlationId: "secrets",
        requestId: "secrets",
        codeVersion: "test",
        protocolVersion: 1,
      });
    await submit("join");
    await submit("other", undefined, null, other);
    const context = contextOf(other);
    const attachment = {
      principalId: other.principalId,
      acknowledgedRevision: null,
      connectionVersion: 1 as const,
      audience: { ...scope, privacyClass: "public_scene" as const, interest: NO_SCENE_INTEREST },
    };
    const read = (previous?: { scene: string; speech: string }) =>
      withClient(fixture.environment, async (client: PostgreSqlClient) => {
        const reader = new PostgreSqlWorldOwnerReader(client);
        const artifacts = new PostgreSqlArtifactStore(client);
        const { projection } = await new PostgreSqlSceneStreamReader(client, reader).read(
          attachment,
          null,
          context,
          { categories: ["public_scene"], inspect: false, command: true },
        );
        const { cursor, frames } = await readScenePerceptions(client, reader, context, attachment, {
          describe: false,
          cues: [],
          artifacts,
          ...(previous && { cursor: previous.scene }),
        });
        expect(cursor).toBeTruthy();
        const page = await readVisitorPage(
          client,
          reader,
          artifacts,
          scope,
          contextOf(other, ["world-guest"]),
          { name: "visitor.speech", cursor: previous?.speech ?? null, maxEvents: 1 },
          "visitor feed test",
        );
        return {
          projection,
          frames,
          scene: cursor!,
          speech: page.cursor,
          events: page.events,
          hasMore: page.hasMore,
          truncated: page.truncated,
        };
      });
    const edit = async (key: string, orders?: object[], actor = finder) => {
      const action = {
        gameId: "game-1",
        round: 1,
        ...(orders ? { kind: "game-orders", orders } : { kind: "game-withdraw" }),
      };
      const result = await submit(key, { action }, null, actor, "visitor.commons");
      expect(result.value).toMatchObject({ status: "committed" });
    };
    const before = await read();
    await edit("first", [{ type: "visitor.move", payload: { exit: "north" } }]);
    expect(await read(before)).toEqual(before);
    await edit("replace", []);
    expect(await read()).toEqual(before);
    await submit("speak", { text: "First" }, null, finder, "visitor.say");
    const speaking = await read();
    await edit("withdraw");
    expect(await read(speaking)).toEqual(speaking);
    await submit("again", { text: "Second" }, null, finder, "visitor.say");
    await withClient(fixture.environment, async (client: PostgreSqlClient) => {
      const flashbacks = new PostgreSqlFlashbackReader(
        client,
        new PostgreSqlCausalInspector(client),
        {
          artifacts: new PostgreSqlArtifactStore(client),
          decodeResource,
        },
      );
      const latest = await read();
      for (const [key, snapshot] of [
        ["speak", speaking],
        ["again", latest],
      ] as const) {
        const replay = await flashbacks.read(
          { version: 1, ...scope, commandId: decodeOpaqueId(key, "CommandId") },
          context,
        );
        expect(replay.replay.status).toBe("not-visible");
        expect(replay.moment.partitionSequence).toBe(snapshot.projection.feedCursor);
      }
      const selection = new PostgreSqlEntitySelectionReader(client);
      const { entities, revision, feedCursor } = latest.projection;
      const request = { version: 1 as const, ...scope, objectId: entities[0]!.objectId };
      const cursor = (offset: bigint) => ({
        observedRevision: String(revision),
        beforeSequence: String(BigInt(feedCursor) + offset),
      });
      const current = await selection.select(request, context, 0n);
      expect(
        (await selection.select({ ...request, cursor: cursor(1n) }, context, 0n)).history,
      ).toEqual(current.history);
      await expect(
        selection.select({ ...request, cursor: cursor(2n) }, context, 0n),
      ).rejects.toBeInstanceOf(EntitySelectionUnavailableError);
    });
    const first = await read(before);
    expect(first.events.map((e) => e.data.text)).toEqual(["First"]);
    expect(first.hasMore).toBe(true);
    expect(first.frames.map((f) => ("speech" in f ? f.speech?.text : undefined))).toEqual([
      "First",
      "Second",
    ]);
    const frame = first.frames[0];
    if (frame?.type !== "perception") throw new Error("missing first speech frame");
    expect((await read({ ...first, scene: frame.cursor })).frames).toEqual(first.frames.slice(1));
    expect(
      (await read({ ...first, scene: `9999999999999999999.${"0".repeat(64)}` })).frames,
    ).toMatchObject([{ type: "perception_gap" }]);
    const second = await read(first);
    expect(second.events.map((e) => e.data.text)).toEqual(["Second"]);
    expect(second.frames).toEqual([]);
    expect(second.hasMore).toBe(false);
    const quiet = await read(second);
    expect(quiet.events).toEqual([]);
    await edit("submit-again", []);
    await edit("close", [], other);
    // All seats have submitted but the deadline command has not yet settled them.
    expect(await read(quiet)).toEqual(quiet);
  });
});
