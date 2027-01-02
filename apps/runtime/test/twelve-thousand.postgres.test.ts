// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: a 12,800-thing world starts, refuses one more, takes a snapshot, restarts and replays from its journal to the same state
import {
  createPartitionSnapshot,
  executeWorldCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  replayPartition,
  replayToSequence,
} from "@clockgrove/application";
import { WORLD_MAX_THINGS } from "@clockgrove/domain";
import {
  MemoryR2Bucket,
  PostgreSqlArtifactStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlPlaceJournal,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { grownWorld, LAMP, replaceStoredState, settleLamp } from "./stored-state.js";
import {
  commandRequest,
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

const PRINCIPAL = "principal-twelve-thousand";

it("starts, snapshots, restarts and replays a world of 12,800 things to one state", async () => {
  expect(WORLD_MAX_THINGS).toBe(12_800);
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await database.applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture");
    const provisioned = await provisionTestWorld(fixture, world, PRINCIPAL);
    const { authorization, behavior, partition } = provisioned;
    const { partitionId } = partition.route;
    const scope = { ...partition.target, partitionId };
    const sql = truthOf(fixture);
    const { state, stored } = grownWorld(world, WORLD_MAX_THINGS - 1);
    await sql(`SET session_replication_role = replica; ${replaceStoredState(partitionId, stored)}`);
    const head = async () => {
      const row = await sql(`SELECT covered_head_sequence || '|' || state_hash || '|' ||
          (SELECT count(*) FROM clockgrove.partition_state_rows WHERE collection = 'thing')
        FROM clockgrove.partition_states`);
      const [sequence, stateHash, things] = row.split("|");
      return { sequence: BigInt(sequence!), stateHash, things };
    };
    const born = await head();
    let { revision } = state;

    /** An owner of the place on a connection of its own, which reads the place when it starts. */
    const own = <T>(work: (act: (id: string, x?: string) => Promise<unknown>) => Promise<T>) =>
      withClient(fixture.environment, async (client) => {
        const journal = new PostgreSqlPlaceJournal(client, { ownerGeneration: 0n });
        const acted = await work(async (id, x) => {
          const settle = settleLamp(world, PRINCIPAL, id, x ?? "0", revision);
          const lamp = state.entities.find(({ objectId }) => objectId === LAMP)!;
          const { archetypeId, pose, spaceId } = lamp;
          const containment = { kind: "object", capacity: 1 };
          // Across the hall from where the lamp settles.
          const spatial = { spaceId, pose: { ...pose, coordinates: [100n, 300n] } };
          const object = { objectId: id, archetypeId, spatial, containment };
          const command =
            x === undefined
              ? { ...settle, type: "object.create", payload: { schemaVersion: 1, object } }
              : settle;
          const { value } = await executeWorldCommand(commandRequest(provisioned, command), {
            journal,
            behavior,
          });
          if (value.status === "committed") revision = BigInt(value.revision);
          return value.status === "refused" ? value.refusal : value.status;
        });
        expect(journal.loads).toBe(1);
        return acted;
      });

    await own(async (act) => {
      expect(await act("made-while-playing")).toBe("committed");
      expect(await act("one-too-many")).toMatchObject({ code: "precondition-failed" });
      expect(await act("settle-1", "305")).toBe("committed");
    });
    await withClient(fixture.environment, async (client) => {
      const ports = {
        snapshots: new PostgreSqlSnapshotStore(client),
        artifacts: new PostgreSqlArtifactStore(client, { bucket: new MemoryR2Bucket() }),
        events: new JournalRangeReader(
          new PostgreSqlJournalRangeSource(client, authorization),
          JOURNAL_EVENT_REGISTRY,
        ),
        birth: new PostgreSqlWorldProvisioningStore(client),
        decodeResource,
      };
      const ref = await createPartitionSnapshot(authorization, scope, ports);
      // The restarted owner opens the stored world, which runs every whole-state check, and acts on.
      await own(async (act) => expect(await act("settle-2", "310")).toBe("committed"));

      const { sequence, stateHash, things } = await head();
      expect(things).toBe("12800");
      const pack = world.behavior.contentHash;
      const resumed = await replayToSequence(authorization, scope, sequence, pack, ports);
      expect(resumed).toMatchObject({ start: ref.snapshotId, stateHash, eventsApplied: 1 });
      const whole = { state, coveredPartitionSequence: born.sequence };
      const rebuilt = await replayPartition(scope, whole, sequence, ports);
      expect(rebuilt).toMatchObject({ stateHash, eventsApplied: 3 });
    });
  });
}, 120_000);
