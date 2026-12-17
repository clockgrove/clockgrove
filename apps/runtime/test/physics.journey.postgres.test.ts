import {
  decodeCanonicalNode,
  encodeCanonicalNode,
  InMemoryRuntimeMetrics,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  verifyPartitionReplay,
} from "@clockgrove/application";
import { decodeRecordedWhy } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { previewSeedProjection } from "@clockgrove/simulator";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { rewriteFixture } from "../local/showcase.js";
import { PostgreSqlCausalInspector } from "../src/inspector.js";
import { RuntimeWorker } from "../src/worker.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { livingHallAuthentication } from "./living-hall-fixture.js";
import {
  advanceCommand,
  type DatabaseFixture,
  packWorld,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

async function physicalWorld() {
  const base = "fixture/reference";
  const { source } = await testWorld(base);
  const component = { type: "clockgrove.physics", version: 1 };
  const physical = (movable: boolean) => (resource: unknown) => {
    const archetype = resource as { components: Record<string, unknown> };
    const state = { movable, mass: 450, material: "granite", shape: "sphere", breakable: false };
    return {
      ...archetype,
      components: { ...archetype.components, [component.type]: { ...component, state } },
    };
  };
  const pack = rewriteFixture(
    { ...source, dependencyArtifacts: [] },
    {
      base,
      rewrites: {
        "archetypes/food-source.json": physical(true),
        "archetypes/cedar.json": physical(false),
        "archetypes/household-food.json": physical(true),
      },
    },
  );
  pack.manifest.components = [...(pack.manifest.components as unknown[]), component];
  const projection = await previewSeedProjection(pack, { sha256: sha256Hex });
  if (!projection.ok) throw new Error(projection.error.message);
  pack.manifest.expectedSeedProjectionHash = projection.value.actual;
  const world = await packWorld(pack);
  if (!world.behavior) throw new Error("missing fixture behavior");
  return { ...world, behavior: world.behavior };
}

it("settles only an authorized move and ties Why to the authenticated mover through replay", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await physicalWorld();
    const provisioned = await provisionTestWorld(fixture, world, "principal-mover");
    const { authorization, partition } = provisioned;
    const auth = livingHallAuthentication(provisioned);
    const truth = truthOf(fixture);
    await withClient(fixture.environment, async (client) => {
      const owner = new PostgreSqlCommandOwner(client);
      const worker = new RuntimeWorker(auth.authenticator, {
        getSpace: () => {
          throw new Error("unexpected space binding");
        },
        inspector: new PostgreSqlCausalInspector(client),
        worldCommands: {
          prepare: async (input, principalId) => {
            const stored = await owner.stored(input, principalId);
            return { tenantMember: true, ready: true, ...(stored === undefined ? {} : { stored }) };
          },
          submit: (input, context) => owner.submit(input, context, () => 0n),
          deny: (input, principalId, denial) => owner.deny(input, principalId, denial),
        },
      });
      const post = async (endpoint: string, fields: object, status: number) => {
        const response = await worker.fetch(
          new Request(`http://local.test/v1/runtime/${endpoint}`, {
            method: "POST",
            headers: { authorization: "Bearer hall-inspect", "content-type": "application/json" },
            body: JSON.stringify({ ...auth.scope, ...fields }),
          }),
        );
        const body = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(status);
        return body;
      };
      const submit = async (key: string, status: number, type: string, payload: object) => {
        const command = {
          ...advanceCommand(world, key, 0n, world.birth.state.revision),
          type,
          payload: { schemaVersion: 1, ...payload },
        };
        return decodeCanonicalNode(
          await post(
            "commands",
            {
              schemaVersion: 1,
              routingEpoch: "0",
              authorityEpoch: "0",
              command: encodeCanonicalNode(command),
            },
            status,
          ),
        );
      };
      const move = async (
        key: string,
        status: number,
        objectId = "fixture.trash-can",
        x = "12500",
        frameId = "frame-grove",
      ) => {
        const pose = { frameId, frameVersion: 1, coordinates: [x, "11000"] };
        return submit(key, status, "object.move_within_space", { objectId, pose });
      };
      auth.grant("runtime:world-command");
      expect(await move("ungranted", 403)).toMatchObject({
        value: { status: "denied", reasonCode: "runtime-grant-missing" },
      });
      for (const [key, objectId, x] of [
        ["walk-movable", "fixture.trash-can", 12500n],
        ["walk-fixed", "fixture.cedar", 12500n],
        ["walk-outside", "fixture.trash-can", 40001n],
      ] as const) {
        const pose = { frameId: "frame-grove", frameVersion: 1, coordinates: [x, 11000n] };
        expect(
          await submit(key, 409, "movement.start", {
            objectId,
            destination: { kind: "pose", pose },
            unitsPerSecond: 1000n,
          }),
        ).toMatchObject({
          value: {
            status: "refused",
            refusal: {
              code: "precondition-failed",
              path: "payload.objectId",
              check: "movement.active-object@1",
            },
          },
        });
      }
      expect(
        await submit("use-gate", 409, "portal.use", {
          objectId: "fixture.trash-can",
          portalId: "fixture.fence-gate",
          unitsPerSecond: 1000n,
        }),
      ).toMatchObject({
        value: {
          status: "refused",
          refusal: {
            code: "precondition-failed",
            path: "payload.objectId",
            check: "portal.active-object@1",
          },
        },
      });
      auth.grant("runtime:world-move-object");
      for (const [key, objectId, x, frameId, path] of [
        ["fixed", "fixture.cedar", "12500", "frame-grove", "payload.objectId"],
        ["outside", "fixture.trash-can", "40001", "frame-grove", "payload.pose"],
        [
          "other-space",
          "fixture.household-food",
          "12500",
          "frame-household-store",
          "payload.objectId",
        ],
      ] as const) {
        expect(await move(key, 409, objectId, x, frameId)).toMatchObject({
          value: {
            status: "refused",
            refusal: { code: "precondition-failed", path, check: "physics.settlement@1" },
          },
        });
      }
      expect(await move("settle", 200)).toMatchObject({
        value: { status: "committed", eventCount: 1 },
      });
      const row = JSON.parse(
        await truth(
          "SELECT json_agg(json_build_object('id',event_id,'event',payload->'kernelEvent')) FROM clockgrove.events WHERE event_type = 'object.settled'",
        ),
      );
      expect(row).toHaveLength(1);
      expect(decodeCanonicalNode(row[0].event)).toMatchObject({
        attribution: {
          principalId: "principal-mover",
          effectiveActorId: "persona-hall",
          causalRootActionId: "action-settle",
        },
        payload: {
          objectId: "fixture.trash-can",
          pose: { frameId: "frame-grove", frameVersion: 1, coordinates: ["12500", "11000"] },
        },
      });
      expect(
        decodeRecordedWhy(await post("why", { version: 1, eventId: row[0].id }, 200)),
      ).toMatchObject({
        commandId: "settle",
        receiptStatus: "committed",
        grounding: { citations: [{ kind: "journal_event", eventId: row[0].id }] },
      });
      const scope = { ...partition.target, partitionId: partition.route.partitionId };
      const replay = await verifyPartitionReplay(authorization, scope, "exact", {
        snapshots: new PostgreSqlSnapshotStore(client),
        artifacts: new PostgreSqlArtifactStore(client),
        events: new JournalRangeReader(
          new PostgreSqlJournalRangeSource(client, authorization),
          JOURNAL_EVENT_REGISTRY,
        ),
        birth: new PostgreSqlWorldProvisioningStore(client),
        decodeResource,
        metrics: new InMemoryRuntimeMetrics(),
      });
      expect(replay.mismatches).toEqual([]);
    });
  });
}, 300_000);
