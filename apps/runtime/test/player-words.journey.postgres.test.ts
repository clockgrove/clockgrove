// test-tier: 1
// test-seconds: 3
// test-claim: A player reads plain resident actions with or without visitor senses and hears one crossing per walk.
// test-reason: Player news and live captions replay the installed pack and PostgreSQL journal.

import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { usesVisitorSenses } from "@clockgrove/kernel";
import { PostgreSqlWorldOwnerReader } from "@clockgrove/persistence";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { editVisitorPolicy } from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { readGuestPerceptions } from "../src/guest-perceptions.js";
import { readScenePerceptions } from "../src/scene-perceptions.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it.each([false, true])("reads resident actions with light %s", async (light) => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "sight", undefined, true, async (source) => {
      const path = "spaces/hall.json";
      const hall = decodeResource(source.resources[path]!, path) as Json;
      hall.regions.push({
        ...hall.regions[0],
        regionId: "rug",
        shape: { kind: "rectangle", min: [30n, 0n], max: [60n, 200n] },
      });
      source.resources[path] = encodeResource(hall);
      source.manifest.spaces.find((s: Json) => s.path === path).sha256 = await sha256Hex(
        source.resources[path],
      );
      await editVisitorPolicy(source, (policy) => ({
        ...policy,
        eventPhrasing: [{ type: "containment.removed", text: "{actorDescription}".repeat(200) }],
        entities: policy.entities.map((item) =>
          light && item.id === "beacon.hammer"
            ? { ...item, light: { flame: false, heat: false } }
            : item,
        ),
      }));
    });
    const { submit, identity, target, route, authorization } = world;
    expect(usesVisitorSenses(world.policy)).toBe(light);
    await submit("join");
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
      correlationId: "player-words",
      requestId: "player-words",
      codeVersion: "test",
      protocolVersion: 1,
    });
    const read = (cursor: string) =>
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
          { describe: false, cues: [], cursor },
        ),
      );
    const cursor = (await read("")).cursor!;

    const keeper = "beacon.master";
    const doAct = async (key: string, type: string, payload: object) => {
      const result = await submit(
        key,
        payload,
        BigInt(await world.sql("SELECT revision FROM clockgrove.partition_states")),
        identity,
        type,
      );
      return result.events.map((event) => event.type);
    };
    expect(
      await doAct("walk", "movement.start", {
        objectId: keeper,
        unitsPerSecond: 1000n,
        destination: {
          kind: "pose",
          pose: { frameId: "frame-hall", frameVersion: 1, coordinates: [100n, 100n] },
        },
      }),
    ).toEqual([
      "movement.started",
      "movement.region-entered",
      "movement.region-exited",
      "movement.region-exited",
      "movement.completed",
    ]);
    await doAct("eat", "resource.consume", {
      consumerId: keeper,
      objectId: "beacon.larder",
      kind: "food",
      quantity: 1,
    });
    await doAct("put", "containment.put", {
      objectId: "beacon.hammer",
      containerId: "beacon.chest",
    });
    await doAct("take", "containment.remove", {
      objectId: "beacon.hammer",
      containerId: "beacon.chest",
    });
    const live = await read(cursor);

    const guest = constructTrustedExecutionContext({
      ...context,
      roles: ["member", "world-guest"],
    });
    const readGuest = (query?: { after: number }) =>
      withClient(fixture.environment, (client) =>
        readGuestPerceptions(
          client,
          new PostgreSqlWorldOwnerReader(client),
          undefined,
          scope,
          guest,
          query,
        ),
      );

    const lines = [
      "Keeper sets off.",
      "Keeper moves about.",
      "Keeper stops.",
      "Keeper uses some of Larder.",
      "Hammer does something with Chest.",
      "Something happened.",
    ];
    expect(live.frames.map((frame) => "description" in frame && frame.description)).toEqual(lines);
    expect((await readGuest({ after: 0 })).items).toEqual(
      lines.map((text) => expect.objectContaining({ text })),
    );
    expect((await readGuest()).perceived).toEqual(lines);
  });
});
