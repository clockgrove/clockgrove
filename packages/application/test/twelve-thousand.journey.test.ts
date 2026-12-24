// test-tier: 0
// test-seconds: 20
// test-claim: a 12,800-thing world starts, is kept live between acts, takes a snapshot, restarts, and replays from its birth and from the snapshot to the same state
import { decodeCanonicalNode } from "@clockgrove/contracts";
import {
  createWorldState,
  parseSpatialRegion,
  WORLD_MAX_THINGS,
  type WorldEvent,
} from "@clockgrove/domain";
import { serializeNamedRandomState } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { containmentFixture, fixturePayload } from "../../kernel/test/containment.scenario.js";
import {
  type CommittedPartitionState,
  createPartitionSnapshot,
  executeWorldCommand,
  type JournalEventDraft,
  LivePartition,
  loadPartitionSnapshot,
  type PartitionSnapshotPorts,
  replayPartition,
  type SnapshotRef,
  type WorldCommandAppend,
  type WorldCommandStep,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const base = await containmentFixture();
const behavior = base.pack.pack;
const frame = { frameId: base.partition.state.spatialFrames[0]!.frameId, frameVersion: 1 };
const physics = { movable: true, mass: 5, material: "brass", shape: "box", breakable: false };
const objectOf = (id: string) => ({ ...fixturePayload(base, id).object, physics });
const { tenantId, worldId, timelineId, partitionId } = base.partition.state;
const spaceId = objectOf("any").spatial.spaceId;
const scope = { ...FIXTURE_SCOPE, tenantId, worldId, timelineId, partitionId, spaceId };

/** The world as born: ten things short of the ceiling, most of them in rooms no act is in. */
const birth = createWorldState({
  ...base.partition.state,
  spatialRegions: [
    parseSpatialRegion({
      ...frame,
      regionId: "yard",
      version: 1,
      shape: { kind: "rectangle", min: [-100n, -100n], max: [100n, 100n] },
    }),
  ],
  entities: Array.from({ length: WORLD_MAX_THINGS - 10 }, (_, index) => {
    const { spatial, ...object } = objectOf(`thing-${String(index).padStart(5, "0")}`);
    const room = index < 100 ? spaceId : `room-${index % 200}`;
    return { ...object, ...spatial, spaceId: room };
  }),
} as never);

/** A partition its owner keeps live, with the journal its acts wrote. */
function ownerOf(document: LivePartition["document"], events: JournalEventDraft[]) {
  const live = new LivePartition(document);
  let last: WorldCommandAppend | undefined;
  const act = async (id: string, type: string, payload: object) => {
    const request = fixtureRequest(scope, id, []);
    const step = (run: WorldCommandStep) => {
      last = run({
        document: live.document,
        live,
        schedules: [],
        coveredHeadSequence: BigInt(events.length),
        revision: live.head.revision,
        packContentHash: behavior.contentHash,
      });
      live.settle(last.outcome === "committed");
      if (last.outcome === "committed") events.push(...last.events);
      return Promise.resolve({ value: last.stableResult, events: [], projectionDelta: null });
    };
    await executeWorldCommand(
      {
        ...request,
        command: {
          ...request.command,
          schemaVersion: 1,
          attribution: {
            ...request.command.attribution,
            principalId: scope.principalId,
            effectiveActorId: scope.principalId,
          },
          type,
          payload,
          expected: { partitionRevision: live.head.revision },
        },
      } as never,
      {
        behavior: { behaviorFor: async () => behavior },
        journal: { executeWorldCommand: (_: unknown, run: WorldCommandStep) => step(run) },
      } as never,
    );
    return last!;
  };
  return { act, live };
}

const settle = (objectId: string, x: number) =>
  [
    "object.move_within_space",
    { schemaVersion: 1, objectId, pose: { ...frame, coordinates: [String(x), "3"] } },
  ] as const;

it("starts, snapshots, restarts and replays a world of 12,800 things to one state", async () => {
  expect(WORLD_MAX_THINGS).toBe(12_800);
  const events: JournalEventDraft[] = [];
  const randomState = serializeNamedRandomState(base.randomState);
  const { act, live } = ownerOf({ state: birth, schedules: [], randomState }, events);
  let append!: WorldCommandAppend;
  for (let index = 0; index < 10; index += 1) {
    append = await act(`make-${index}`, "object.create", {
      schemaVersion: 1,
      object: fixturePayload(base, `made-${index}`).object,
    });
    expect(append.stableResult).toMatchObject({ status: "committed" });
  }
  expect(
    (
      await act("one-more", "object.create", {
        schemaVersion: 1,
        object: fixturePayload(base, "one-more").object,
      })
    ).stableResult,
  ).toMatchObject({
    status: "refused",
  });

  // The owner's acts from here on put no whole state together, and name the one thing they changed.
  const steps = live.steps()!.materialized;
  for (const x of [1, 2, 3]) {
    append = await act(`settle-${x}`, ...settle("thing-00007", x));
    expect(append.stableResult).toMatchObject({ status: "committed" });
    expect(append.rowChanges!.put.map(({ key }) => key)).toEqual(["thing-00007"]);
  }
  expect(live.steps()!.materialized).toBe(steps);

  const kept = new Map<string, Uint8Array>();
  let ref!: SnapshotRef;
  const ports = {
    snapshots: {
      record: async (_: unknown, recorded: SnapshotRef) => (ref = recorded),
      readCognition: async () => undefined,
    },
    artifacts: {
      put: async (_: unknown, input: { artifactId: string; bytes: Uint8Array }) => {
        kept.set(input.artifactId, input.bytes);
        return input;
      },
      get: async (_: unknown, { artifactId }: { artifactId: string }) => ({
        bytes: kept.get(artifactId)!,
      }),
    },
  } as unknown as PartitionSnapshotPorts;
  const covered = events.length;
  await createPartitionSnapshot({} as never, scope as never, ports, {
    scope: { tenantId, worldId, timelineId, partitionId, spaceId },
    streamId: scope.streamId,
    coveredPartitionSequence: BigInt(covered),
    coveredStreamSequence: BigInt(covered),
    packContentHash: behavior.contentHash,
    stored: append.state!,
    continuationOpen: false,
  } as unknown as CommittedPartitionState);
  for (const x of [4, 5]) append = await act(`later-${x}`, ...settle("thing-00008", x));
  const { stateHash } = append.state!;
  expect(live.head.revision).toBe(birth.revision + BigInt(events.length));

  // Restarted from its snapshot, the world opens (every state check runs) and takes up its journal.
  const { document } = await loadPartitionSnapshot({} as never, ref, behavior.contentHash, ports);
  const again = ownerOf(document, []);
  const world = again.live.begin(behavior);
  for (const { payload } of events.slice(covered))
    world.replay(
      decodeCanonicalNode((payload as { kernelEvent: never }).kernelEvent) as unknown as WorldEvent,
    );
  expect(world.stateHash).toBe(stateHash);

  // Rebuilt from its birth and whole journal, it is the same state.
  const readPartition = async (_: unknown, range?: { from?: bigint; to?: bigint }) =>
    events.slice(Number(range!.from!) - 1, Number(range!.to!));
  const rebuilt = await replayPartition(
    scope as never,
    { state: birth, coveredPartitionSequence: 0n },
    BigInt(events.length),
    { events: { readPartition } } as never,
  );
  expect(rebuilt.stateHash).toBe(stateHash);
  expect(rebuilt.state.entities).toHaveLength(12_800);
}, 60_000);
