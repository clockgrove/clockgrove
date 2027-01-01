// test-tier: 1
// test-seconds: 6.1
// test-claim: A player reads plain resident actions with or without visitor senses and reads repeated crossings once without losing news positions.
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
import { runWithGuestCitations } from "../src/guest-citations.js";
import { readGuestPerceptions, readVisitorPage } from "../src/guest-perceptions.js";
import { collectSceneCues, type SceneCueHint } from "../src/scene-cues.js";
import { readScenePerceptions } from "../src/scene-perceptions.js";
import { testPlayerCaller } from "./trusted-context.js";
import { putResource, visitorFixture } from "./visitor-fixture.js";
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
      const senses = "policies/perception.json";
      const perception = decodeResource(source.resources[senses]!, senses) as Json;
      perception.policy.modalities.push({ modality: "sound", range: 20000 });
      await putResource(source, "policies", senses, perception);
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
    const cues: SceneCueHint[] = [];
    const read = (cursor: string, hints: SceneCueHint[] = []) =>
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
          { describe: false, cues: hints, cursor },
        ),
      );
    const cursor = (await read("")).cursor!;

    const guest = constructTrustedExecutionContext({
      ...context,
      roles: ["member", "world-guest"],
    });
    const page = (cursor: string | null) =>
      withClient(fixture.environment, (client) =>
        runWithGuestCitations({ RUNTIME_SIGNING_SECRET: "player-words-journey" }, () =>
          readVisitorPage(
            client,
            new PostgreSqlWorldOwnerReader(client),
            undefined,
            scope,
            guest,
            { name: "visitor.perception", cursor, maxEvents: 1 },
            "player-words-journey",
          ),
        ),
      );
    let subscription = await page(null);

    const keeper = "beacon.master";
    const doAct = async (key: string, type: string, payload: object) => {
      const result = await submit(
        key,
        payload,
        BigInt(await world.sql("SELECT revision FROM clockgrove.partition_states")),
        identity,
        type,
      );
      collectSceneCues(cues, result.events.length, result.events);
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
    const audible = await read(
      cursor,
      cues.map((cue) => ({ ...cue, expiresAt: "2099-01-01T00:00:00Z" })),
    );
    expect
      .soft(audible.frames.map((frame) => "description" in frame && frame.description))
      .toEqual([
        "Keeper sets off. You hear footsteps.",
        "Keeper moves about. You hear footsteps.",
        "Keeper stops. You see movement.",
        ...lines.slice(3),
      ]);
    // A new reader starting after the first crossing has seen none of this walk.
    const first = live.frames[1];
    if (first?.type !== "perception") throw new Error("Missing first crossing");
    const late = await read(first.cursor);
    expect
      .soft(late.frames.map((frame) => "description" in frame && frame.description))
      .toEqual(lines.slice(1));
    // All three crossings still occupy positions, even when presented as one line.
    const resumed = await readGuest({ after: 4 });
    expect.soft(resumed.next).toBe(8);
    expect
      .soft(resumed.items)
      .toEqual(lines.slice(2).map((text) => expect.objectContaining({ text })));
    expect(live.frames.map((frame) => "description" in frame && frame.description)).toEqual(lines);
    expect((await readGuest({ after: 0 })).items).toEqual(
      lines.map((text) => expect.objectContaining({ text })),
    );
    for (const text of lines) {
      subscription = await page(subscription.cursor);
      expect(subscription.events.map((event) => event.data.text)).toEqual([text]);
    }
    expect(subscription.hasMore).toBe(false);
    expect((await readGuest()).perceived).toEqual(lines);
  });
});
