// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: A robbed resident warns another player of the thief once, aloud and by rule, unless it promised
//   silence or never saw who did it.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlWorldOwnerReader } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import type { Json } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { readScenePerceptions } from "../src/scene-perceptions.js";
import { testPlayerCaller } from "./trusted-context.js";
import { putResource, visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";

const keeper = "beacon.master";
const objectId = "beacon.hammer";
const bo = {
  principalId: decodeOpaqueId("bo", "PrincipalId"),
  worldMembershipId: decodeOpaqueId("bo-member", "WorldMembershipId"),
  personaId: decodeOpaqueId("bo-persona", "WorldPersonaId"),
};

it.each(["here", "later", "quiet", "dark"])("warns the other player (%s)", async (mode) => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "sight", undefined, true, async (source) => {
      const edit = async (path: string, change: (value: Json) => void) => {
        const value = decodeResource(source.resources[path]!, path) as Json;
        change(value);
        await putResource(source, "policies", path, value);
      };
      await edit("policies/behavior.json", ({ policy }) => {
        const belongings = [{ objectId, owner: { kind: "character", objectId: keeper } }];
        policy.ownership = { schemaVersion: 1, open: ["beacon.hall"], belongings };
      });
      await edit("policies/perception.json", ({ policy }) => {
        policy.modalities.push({ modality: "sound", range: 20000 });
      });
      await edit("policies/visitors.json", ({ spaces }) => {
        if (mode === "dark") spaces.find((room: Json) => room.id === "beacon.hall").dark = true;
      });
      const path = "policies/deeds.json";
      source.manifest.policies.push({ id: "beacon.deeds", path, version: 1 });
      const deeds = { type: "clockgrove.deed-policy", schemaVersion: 1, encounters: ["warn"] };
      await putResource(source, "policies", path, deeds);
    });
    Object.assign(world.visitors, { playerNameSkeleton: (name: string) => name });
    const { submit, sql, target, route, authorization, identity: ada } = world;
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','bo');
      INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'bo','bo-member','bo-persona',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    const act = async (key: string, who: typeof ada, input: string | object, type?: string) => {
      const revision = BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
      const { value } = await submit(key, input, revision, who, type);
      expect(value, key + JSON.stringify(value)).toMatchObject({ status: "committed" });
    };
    const scope = { ...target, spaceId: route.spaceId };
    const heard = async () => {
      const context = constructTrustedExecutionContext({
        version: 1,
        ...scope,
        ...bo,
        ...testPlayerCaller,
        roles: ["member"],
        grants: ["runtime:world-command", "runtime:world-observe"],
        privacyCeiling: authorization.privacyCeiling,
        correlationId: "warned",
        requestId: "warned",
        codeVersion: "test",
        protocolVersion: 1,
      });
      const interest = { selection: null, conversation: false, operator: false };
      const { frames } = await withClient(fixture.environment, (client) =>
        readScenePerceptions(
          client,
          new PostgreSqlWorldOwnerReader(client),
          context,
          {
            principalId: bo.principalId,
            acknowledgedRevision: null,
            connectionVersion: 1,
            audience: { ...scope, privacyClass: "public_scene", interest },
          },
          { describe: false, cues: [], after: 0n },
        ),
      );
      const said = frames.map((frame) => ("description" in frame ? frame.description : ""));
      return said.filter((text) => text.includes("calls out"));
    };
    await act("ada", ada, { name: "Ada" }, "visitor.join");
    await act("bo", bo, { name: "Bo" }, "visitor.join");
    if (mode === "quiet")
      await act("ask", ada, { characterId: keeper, action: { kind: "quiet" } }, "visitor.ask");
    if (mode === "later") await act("away", bo, "north");
    await act("take", ada, { kind: "pickup", objectId });
    await act("idle", ada, { text: "Hm." }, "visitor.say");
    if (mode === "later") {
      // The thief alone is never warned of themselves.
      expect(await heard()).toEqual([]);
      await act("back", bo, "south");
    }
    const warning = "Keeper calls out. “Ada took the hammer. Watch them.”";
    await act("again", bo, { text: "Oh." }, "visitor.say");
    await act("more", ada, { text: "What?" }, "visitor.say");
    expect(await heard()).toEqual(mode === "here" || mode === "later" ? [warning] : []);
    await expectHistoryReplayInert({
      sql,
      scope: { ...target, ...route },
      withSqlClient: (read) => withClient(fixture.environment, read),
    });
  });
});
