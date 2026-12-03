import { readFile } from "node:fs/promises";
import { executeWorldCommand } from "@clockgrove/application";
import {
  decodeFlashback,
  decodeObserverSceneMessage,
  decodeOpaqueId,
  decodeSceneSurfaces,
  type SceneConnectionAttachment,
} from "@clockgrove/contracts";
import { PostgreSqlArtifactStore, PostgreSqlWorldCommandJournal } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { REPO_ROOT } from "../../../packages/simulator/cli/repo.js";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { PostgreSqlFlashbackReader } from "../src/flashback.js";
import { PostgreSqlCausalInspector } from "../src/inspector.js";
import { PostgreSqlSceneStreamReader } from "../src/observation.js";
import type { SceneAuthorityFacts } from "../src/scene-audience.js";
import { SceneDelivery, type SceneSocket } from "../src/scene-delivery.js";
import { decodeScenePresentations } from "../src/scene-presentation.js";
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

// Issues 267 and 648: the scene carries a zone's settled channels, their bands, its mark capacity
// and its recent marks as facts from state, the same live, in a patch to an open scene and in a
// flashback of the moment; a marker the read's scene does not project is never named. How a zone
// looks (labels, treatments, sentences, decal budgets) is the web client's, not the feed's.
it("projects a scratched zone's settled channels, bands and marks from state, the same live and replayed", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture/reference");
    const provisioned = await provisionTestWorld(fixture, world, "principal-surfaces");
    const auth = livingHallAuthentication(provisioned);
    const runtime = JSON.parse(
      await readFile(`${REPO_ROOT}/worlds/fixture/reference/runtime.json`, "utf8"),
    );
    const presentations = decodeScenePresentations(JSON.stringify(runtime.presentations));
    await withClient(fixture.environment, async (client) => {
      const context = await auth.authenticator
        .identify(
          new Request("http://local.test/v1/runtime/scene", {
            method: "POST",
            headers: { authorization: "Bearer hall-inspect" },
            body: JSON.stringify({ version: 1, ...auth.scope }),
          }),
        )
        .then((identified) =>
          auth.authenticator.authorize(
            identified,
            {
              requestId: "surface-scene",
              correlationId: decodeOpaqueId("correlation-surface", "CorrelationId"),
            },
            "runtime:world-observe",
          ),
        );
      const attachment = {
        principalId: provisioned.authorization.principalId,
        acknowledgedRevision: null,
        connectionVersion: 1,
        audience: {
          ...auth.scope,
          privacyClass: "public_scene",
          interest: { selection: null, conversation: false, operator: false },
        },
      } as SceneConnectionAttachment;
      const facts: SceneAuthorityFacts = {
        categories: ["public_scene"],
        command: false,
        inspect: false,
      };
      // A scene the real delivery opened before the scratch: the scratch reaches it as a patch.
      const socketOf = () => {
        let stored: unknown = attachment;
        const sent: string[] = [];
        const closed: [number, string][] = [];
        const socket: SceneSocket = {
          deserializeAttachment: () => stored,
          serializeAttachment: (value) => {
            stored = value;
          },
          send: (message) => sent.push(message),
          close: (code, reason) => closed.push([code, reason]),
        };
        return { socket, sent, closed };
      };
      const delivery = new SceneDelivery(
        async () => ({ key: "surfaces" }),
        (opened, _authority, from) =>
          new PostgreSqlSceneStreamReader(client, presentations).read(opened, from, context, facts),
        (error) => {
          throw error;
        },
      );
      const resume = {
        protocolVersion: 1,
        type: "resume",
        lastAppliedRevision: null,
        assetManifestVersion: 2,
      } as const;
      const open = socketOf();
      await delivery.resume(open.socket, resume);
      // A fresh resume is told a snapshot is coming, then sent it.
      const projections = () =>
        open.sent
          .map((wire) => JSON.parse(wire))
          .filter((message) => message.lane === "projection")
          .map(decodeObserverSceneMessage);
      const opened = projections()[0]!;
      if (opened.type !== "snapshot") throw new Error("expected the opening snapshot");
      expect(
        opened.payload.surfaces?.zones.find((zone) => zone.zoneId === "cedar-bark")?.channels,
      ).toEqual([
        { channel: "wear", value: 0, max: 1000, bands: [] },
        { channel: "scent", value: 0, max: 1000, bands: [] },
      ]);

      const scratch = {
        ...advanceCommand(world, "surface-scratch", 0n, world.birth.state.revision),
        type: "surface.interact",
        attribution: { effectiveActorId: "fixture.keeper", causalRootActionId: "action-scratch" },
        payload: {
          schemaVersion: 1,
          actorId: "fixture.keeper",
          zoneId: "cedar-bark",
          interactionId: "scratch",
          intensity: 10000,
          point: { u: 3000, v: 7000 },
        },
      } as unknown as ReturnType<typeof advanceCommand>;
      expect(
        (
          await executeWorldCommand(commandRequest(provisioned, scratch), {
            journal: new PostgreSqlWorldCommandJournal(client),
            behavior: provisioned.behavior,
          })
        ).outcome,
      ).toBe("committed");

      const live = await new PostgreSqlSceneStreamReader(client, presentations).read(
        attachment,
        null,
        context,
        facts,
      );
      const at = world.birth.state.simulationTime;
      const surfaces = live.projection.surfaces;
      // The weather follows its schedule, so the channels settled under no rain hold.
      expect(Object.keys(surfaces ?? {})).toEqual(["zones"]);
      expect(surfaces?.zones.find((zone) => zone.zoneId === "cedar-bark")).toEqual({
        zoneId: "cedar-bark",
        host: { kind: "object", objectId: "fixture.cedar" },
        channels: [
          { channel: "wear", value: 300, max: 1000, bands: ["scratched"] },
          { channel: "scent", value: 400, max: 1000, bands: ["marked"] },
        ],
        markCapacity: 4,
        marks: [{ actorId: "fixture.keeper", at, intensity: 10000, point: { u: 3000, v: 7000 } }],
      });
      // The garden bed starts muddy, unmarked; the clean porch and path are in no band.
      expect(
        surfaces?.zones
          .filter((zone) => zone.zoneId !== "cedar-bark")
          .map(({ zoneId, host, channels, markCapacity, marks }) => [
            zoneId,
            host.kind,
            channels.map(({ channel, value, bands }) => [channel, value, bands]),
            markCapacity,
            marks.length,
          ]),
      ).toEqual([
        ["fence-path", "region", [["trodden", 0, []]], 0, 0],
        ["porch-boards", "region", [["mud", 0, []]], 4, 0],
        [
          "garden-bed",
          "region",
          [
            ["mud", 600, ["muddy"]],
            ["depth", 0, []],
          ],
          3,
          0,
        ],
      ]);

      // A flashback of the scratch replays the moment from the journal and draws the same surfaces.
      const worker = new RuntimeWorker(auth.authenticator, {
        getSpace: () => {
          throw new Error("a flashback cannot route a command");
        },
        flashback: new PostgreSqlFlashbackReader(client, new PostgreSqlCausalInspector(client), {
          artifacts: new PostgreSqlArtifactStore(client),
          decodeResource,
          presentations,
        }),
      });
      const response = await worker.fetch(
        new Request("http://local.test/v1/runtime/flashback", {
          method: "POST",
          headers: { authorization: "Bearer hall-inspect", "content-type": "application/json" },
          body: JSON.stringify({ version: 1, ...auth.scope, commandId: "surface-scratch" }),
        }),
      );
      expect(response.status).toBe(200);
      const flashback = decodeFlashback(await response.json());
      const moment = flashback.frames.find((frame) => frame.moment);
      expect(moment?.projection.surfaces).toEqual(surfaces);

      // The open scene receives the scratch as a patch whose `set_surfaces` is the snapshot's.
      await delivery.publish(open.socket);
      const patched = projections()[1]!;
      if (patched.type !== "patch") throw new Error("expected a patch");
      expect(patched.payload.fromRevision).toBe(opened.payload.revision);
      expect(patched.payload.toRevision).toBe(live.projection.revision);
      expect(patched.payload.operations.filter((op) => op.op === "set_surfaces")).toEqual([
        { op: "set_surfaces", surfaces },
      ]);

      // A marker the scene does not project is never named there: a visitor belonging to another
      // space, standing in the neighborhood's garden, digs the bed; the neighborhood's scene, read
      // through the real reader for this audience, shows the dig with no actor id.
      const commit = async (command: ReturnType<typeof advanceCommand>) => {
        const result = await executeWorldCommand(commandRequest(provisioned, command), {
          journal: new PostgreSqlWorldCommandJournal(client),
          behavior: provisioned.behavior,
        });
        expect(result.outcome).toBe("committed");
      };
      const readScene = () =>
        new PostgreSqlSceneStreamReader(client, presentations).read(
          attachment,
          null,
          context,
          facts,
        );
      const head = async () => (await readScene()).projection.revision;
      await commit({
        ...advanceCommand(world, "surface-visitor", 0n, await head()),
        type: "object.create",
        payload: {
          schemaVersion: 1,
          object: {
            objectId: "fixture.visitor",
            archetypeId: "fixture.resident-kind@1",
            spatial: {
              spaceId: "fixture.zz-household-store",
              pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [22000n, 8000n] },
            },
          },
        },
      } as unknown as ReturnType<typeof advanceCommand>);
      await commit({
        ...advanceCommand(world, "surface-dig", 0n, await head()),
        type: "surface.interact",
        attribution: { effectiveActorId: "fixture.visitor", causalRootActionId: "action-dig" },
        payload: {
          schemaVersion: 1,
          actorId: "fixture.visitor",
          zoneId: "garden-bed",
          interactionId: "dig",
          intensity: 10000,
          point: { u: 5000, v: 5000 },
        },
      } as unknown as ReturnType<typeof advanceCommand>);
      const after = await readScene();
      expect(after.projection.entities.map((entity) => entity.objectId)).not.toContain(
        "fixture.visitor",
      );
      const garden = after.projection.surfaces?.zones.find((zone) => zone.zoneId === "garden-bed");
      expect(garden?.marks).toEqual([
        { actorId: null, at, intensity: 10000, point: { u: 5000, v: 5000 } },
      ]);
      expect(garden?.channels).toEqual([
        { channel: "mud", value: 600, max: 1000, bands: ["muddy"] },
        { channel: "depth", value: 150, max: 300, bands: ["shallow"] },
      ]);
      // The keeper, projected, is still named on the bark it scratched.
      expect(
        after.projection.surfaces?.zones.find((zone) => zone.zoneId === "cedar-bark")?.marks,
      ).toEqual([{ actorId: "fixture.keeper", at, intensity: 10000, point: { u: 3000, v: 7000 } }]);
      // The decoder refuses a scene that names an actor it does not project.
      const cedar = decodeOpaqueId("fixture.cedar", "ObjectId");
      expect(() =>
        decodeSceneSurfaces(
          {
            zones: [
              { ...garden, marks: [{ ...garden?.marks[0], actorId: "fixture.visitor", at: "0" }] },
            ],
          },
          "surfaces",
          new Set([cedar]),
        ),
      ).toThrow("entity is not projected");
    });
  });
});
