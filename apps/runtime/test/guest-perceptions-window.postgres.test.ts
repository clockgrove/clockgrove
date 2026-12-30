// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2.5
// test-claim: A shared guest's perception read reports speech from before the partition moved a
//   scene feed's replay window and more, where a cursor read reports a gap, and another visitor's strike
//   but not their own; a guest in the dark hears a phrased event's place as look shows it, never by name
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlWorldOwnerReader } from "@clockgrove/persistence";
import { describePerception, VISITOR_POLICY_TYPE } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { readGuestPerceptions } from "../src/guest-perceptions.js";
import { SCENE_FEED_WINDOW } from "../src/scene-feed.js";
import { publicLabels, readScenePerceptions } from "../src/scene-perceptions.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

// A shared guest's MCP read (`after`, issue 1761) reports everything since its last call, however
// far the partition moved; a socket's cursor read keeps the scene feed's replay window.
it("reads a guest's speech past the scene feed's replay window", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "sound");
    const { submit, sql, identity, target, route, authorization } = world;
    const alice = {
      principalId: decodeOpaqueId("alice", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
    };
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','alice');
      INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader';
      UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe') WHERE principal_id='reader'`);
    await submit("join");
    await submit("alice-join", undefined, null, alice);
    const { tenantId, worldId, timelineId } = target;
    const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
    const context = constructTrustedExecutionContext({
      version: 1,
      ...scope,
      ...identity,
      ...testPlayerCaller,
      roles: ["member"],
      grants: ["runtime:world-command", "runtime:world-observe"],
      privacyCeiling: authorization.privacyCeiling,
      correlationId: "speech",
      requestId: "speech",
      codeVersion: "test",
      protocolVersion: 1,
    });
    const read = (position: { after: bigint } | { cursor: string }) =>
      withClient(fixture.environment, (client) =>
        readScenePerceptions(
          client,
          new PostgreSqlWorldOwnerReader(client),
          context,
          {
            principalId: identity.principalId,
            acknowledgedRevision: null,
            connectionVersion: 1,
            audience: {
              ...scope,
              privacyClass: "public_scene",
              interest: { selection: null, conversation: false, operator: false },
            },
          },
          { describe: false, cues: [], ...position },
        ),
      );
    const cursor = (await read({ cursor: "" })).cursor ?? "";
    const start = BigInt(cursor.split(".")[0]!);
    await submit("before", { text: "Before" }, null, alice, "visitor.say");
    // A lost join reply leaves no checkpoint. The first successful read still includes later speech.
    const guest = constructTrustedExecutionContext({
      ...context,
      roles: ["member", "world-guest"],
    });
    const readGuest = () =>
      withClient(fixture.environment, (client) =>
        readGuestPerceptions(
          client,
          new PostgreSqlWorldOwnerReader(client),
          undefined,
          scope,
          guest,
        ),
      );
    const recovered = await readGuest();
    expect(recovered.speech).toEqual([
      {
        speaker: { id: "alice-persona", name: "A visitor", kind: "visitor" },
        kind: "say",
        text: "Before",
      },
    ]);
    // Another visitor's strike is heard from the record, once; the guest's own is their outcome.
    const strike = (targetId: string) => ({ toolId: "beacon.hammer", targetId, use: "strike" });
    const glass = strike("beacon.glass");
    expect((await submit("warning", glass, 0n, alice, "visitor.use")).value).toMatchObject({
      refusal: { code: "confirmation-required" },
    });
    await submit("theirs", { ...glass, confirmCommandId: "warning" }, 0n, alice, "visitor.use");
    const { items, perceived } = await readGuest();
    expect(perceived).toEqual(["You hear a crash here."]);
    expect(items).toMatchObject([{ category: "sound", eventIds: ["theirs:event:0"] }]);
    const own = await submit("own", strike("beacon.desk"), 1n, identity, "visitor.use");
    expect(own.events).toHaveLength(1);
    expect((await readGuest()).perceived).toEqual([]);
    // Move the partition a replay window and more past the speech without committing that many acts.
    const head = start + BigInt(SCENE_FEED_WINDOW) + 2n;
    await sql(`UPDATE clockgrove.timeline_partitions SET head_sequence=${head};
      UPDATE clockgrove.partition_states SET covered_head_sequence=${head}`);
    await submit("after", { text: "After" }, null, alice, "visitor.say");
    const speech = ({ frames }: Awaited<ReturnType<typeof read>>) =>
      frames.flatMap((frame) => ("speech" in frame && frame.speech ? [frame.speech.text] : []));
    expect(speech(await read({ after: start }))).toEqual(["Before", "After"]);
    const windowed = await read({ cursor });
    expect(windowed.frames[0]).toMatchObject({ type: "perception_gap" });
    expect(speech(windowed)).toEqual(["After"]);
  });
});

it("consumes a listener-only hearing even when no public event follows it", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, sql, identity, target, route, authorization } = await visitorFixture(
      fixture,
      "dark",
    );
    await sql(
      "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe') WHERE principal_id='reader'",
    );
    const { tenantId, worldId, timelineId } = target;
    const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
    const guest = constructTrustedExecutionContext({
      version: 1,
      ...scope,
      ...identity,
      ...testPlayerCaller,
      roles: ["member", "world-guest"],
      grants: ["runtime:world-command", "runtime:world-observe"],
      privacyCeiling: authorization.privacyCeiling,
      correlationId: "hearing",
      requestId: "hearing",
      codeVersion: "test",
      protocolVersion: 1,
    });
    const read = () =>
      withClient(fixture.environment, (client) =>
        readGuestPerceptions(
          client,
          new PostgreSqlWorldOwnerReader(client),
          undefined,
          scope,
          guest,
        ),
      );
    await submit("join");
    await read();
    await submit(
      "ignite",
      { action: { kind: "light", target: "beacon.hammer" } },
      null,
      identity,
      "visitor.sense",
    );
    expect((await read()).perceived).toEqual([
      "Light reaches you now.",
      "The hum stops. Why? light (ignite).",
    ]);
    expect((await read()).perceived).toEqual([]);
  });
});

// A guest in the dark hears a place as look shows it: "Darkness", never its name or id (#1869).
it("phrases a heard event's place in the dark as look does", () => {
  const policy = {
    type: VISITOR_POLICY_TYPE,
    schemaVersion: 1,
    entrySpaceId: "beacon.vault",
    spaces: [
      {
        id: "beacon.vault",
        name: "Secret vault",
        description: "Gold everywhere.",
        dark: true,
        exits: [],
      },
    ],
    entities: [],
    eventPhrasing: [{ type: "clatter", text: "A clatter in {space}. {spaceDescription}" }],
  } as const;
  const visitor = {
    personaId: "persona-guest",
    senses: { burning: [], discoveries: [], crossings: [] },
    policy,
  } as unknown as Parameters<typeof publicLabels>[0];
  const heard = (lit: boolean) =>
    describePerception(publicLabels(visitor, lit), {
      type: "clatter",
      modality: "sound",
      detailLevel: "full",
      spaceId: "beacon.vault",
    });
  expect(heard(true)).toBe("A clatter in Secret vault. Gold everywhere.");
  expect(heard(false)).toBe("A clatter in Darkness. It is too dark to see.");
});
