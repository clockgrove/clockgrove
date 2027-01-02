// test-tier: 1
// test-seconds: 0.5
// test-claim: An authorized Mirror Room observer can inspect the tablet and replay its journaled
//   scratch with exact marks and interaction mode.
// test-reason: Requires the shipped pack, PostgreSQL journal and public observation routes
//   together.

import { executeWorldCommand } from "@clockgrove/application";
import {
  decodeEntitySelection,
  decodeFlashback,
  decodeFlashbackMarks,
} from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import traces from "../../../worlds/mirror-room/scenarios/mirror-room-traces.json" with {
  type: "json",
};
import { PostgreSqlFlashbackReader } from "../src/flashback.js";
import { PostgreSqlFlashbackMarksReader } from "../src/flashback-marks.js";
import { PostgreSqlCausalInspector } from "../src/inspector.js";
import {
  PostgreSqlEntitySelectionReader,
  PostgreSqlLivingSceneReader,
} from "../src/observation.js";
import { RuntimeWorker } from "../src/worker.js";
import { livingHallAuthentication } from "./living-hall-fixture.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  withClient,
} from "./world-fixture.js";

it("inspects the mirror room tablet and follows its scratch to the marked scene", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("mirror-room");
    const provisioned = await provisionTestWorld(fixture, world, "principal-mirror-room");
    const auth = livingHallAuthentication(provisioned);
    await withClient(fixture.environment, async (client) => {
      const step = traces.steps.find((item) => item.key === "physical-trace");
      if (step?.type !== "surface.interact" || !step.via)
        throw new Error("expected the authored scratch");
      const command = advanceCommand(world, step.key, 0n, world.birth.state.revision);
      const scratch = {
        ...command,
        type: step.type,
        attribution: { ...command.attribution, effectiveActorId: step.via.actor },
        payload: { schemaVersion: step.version, ...step.payload },
      } as ReturnType<typeof advanceCommand>;
      const result = await executeWorldCommand(commandRequest(provisioned, scratch), {
        journal: new PostgreSqlWorldCommandJournal(client),
        behavior: provisioned.behavior,
      });
      expect(result.outcome).toBe("committed");
      const event = result.events.find((row) => row.type === "surface.interacted");
      expect(event).toBeDefined();
      const worker = new RuntimeWorker(auth.authenticator, {
        getSpace: () => {
          throw new Error("inspection cannot route a world command");
        },
        observation: {
          observe: (scope, context) =>
            new PostgreSqlLivingSceneReader(new PostgreSqlWorldOwnerReader(client)).observe(
              scope,
              context,
            ),
          select: (input, context) =>
            new PostgreSqlEntitySelectionReader(client).select(
              input,
              context,
              BigInt(Date.parse(world.birth.clock.wallEpoch)),
            ),
          marks: (input, context) =>
            new PostgreSqlFlashbackMarksReader(client).read(input, context),
        },
        flashback: new PostgreSqlFlashbackReader(client, new PostgreSqlCausalInspector(client), {
          artifacts: new PostgreSqlArtifactStore(client),
          decodeResource,
        }),
      });
      const post = (route: string, fields: object) =>
        worker.fetch(
          new Request(`http://local.test/v1/runtime/${route}`, {
            method: "POST",
            headers: { authorization: "Bearer hall-inspect", "content-type": "application/json" },
            body: JSON.stringify({ version: 1, ...auth.scope, ...fields }),
          }),
        );
      const clue = { objectId: "mirror-room.clue" };
      const selected = await post("entity", clue);
      expect(selected.status).toBe(200);
      expect(decodeEntitySelection(await selected.json())).toMatchObject({
        entity: { ...clue, archetypeId: "mirror-room.clue-kind@1" },
        physical: { resource: null, needs: null },
        privacyClass: "public_scene",
      });
      const history = await post("flashback/marks", clue);
      expect(history.status).toBe(200);
      const marks = decodeFlashbackMarks(await history.json());
      expect(marks.zones).toHaveLength(1);
      const zone = marks.zones[0]!;
      expect(zone).toMatchObject({
        zoneId: "clue-face",
        host: { kind: "object", ...clue },
        marks: 1,
        more: 0,
      });
      const scratches = zone.moments.filter((moment) => moment.kind === "interacted");
      expect(scratches).toEqual([
        expect.objectContaining({
          eventId: event!.eventId,
          commandId: "physical-trace",
          actorId: "mirror-room.mirror",
          interactionId: "scratch",
          leftMark: true,
          simulationTime: "0",
        }),
      ]);
      const replay = await post("flashback", { eventId: scratches[0]!.eventId });
      expect(replay.status).toBe(200);
      const flashback = decodeFlashback(await replay.json());
      expect(flashback.moment.eventIds).toContain(scratches[0]!.eventId);
      expect(flashback.moment.partitionSequence).toBe(scratches[0]!.partitionSequence);
      const moment = flashback.frames.find((frame) => frame.moment);
      const modes = Object.fromEntries(
        moment!.projection.interactions.map((card) => [card.entityId, card.mode]),
      );
      expect(modes).toMatchObject({
        "mirror-room.clue": "inspectable",
        "mirror-room.clock": "reactive",
        "mirror-room.mirror": "cognitive",
        "mirror-room.room": "interpreted",
      });
      expect(
        moment?.projection.interactions.find((card) => card.entityId === clue.objectId),
      ).toEqual({
        entityId: clue.objectId,
        mode: "inspectable",
        actions: [
          { kind: "inspect", availability: "enabled" },
          { kind: "history", availability: "enabled" },
        ],
      });
      expect(moment?.projection.surfaces?.zones).toEqual([
        {
          zoneId: "clue-face",
          host: { kind: "object", ...clue },
          channels: [{ channel: "wear", value: 180, max: 1000, bands: ["scratched"] }],
          markCapacity: 4,
          marks: [
            { actorId: "mirror-room.mirror", at: 0n, intensity: 6000, point: { u: 3000, v: 5000 } },
          ],
        },
      ]);
      auth.revoke();
      expect((await post("flashback/marks", clue)).status).toBe(403);
    });
  });
});
