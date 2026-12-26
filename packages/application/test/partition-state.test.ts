// test-tier: 0
// test-seconds: 0
// test-claim: Round-trips a stored partition document and keeps the simulator's state hash

import type { DecisionTrace, ScriptedCognitionState, WorldState } from "@clockgrove/domain";
import type { ScheduleQueue, WorldScheduledPayload } from "@clockgrove/kernel";
import { expect, it } from "vitest";

import {
  decodeCanonicalNode,
  decodePartitionState,
  encodePartitionCognition,
  encodePartitionState,
  PartitionStateIntegrityError,
  previousWorldStateHash,
  routineCognitionReads,
  worldStateHash,
} from "../src/index.js";

// The codec does not interpret the state, so a small stand-in exercises every stored field.
const state = {
  schemaVersion: 1,
  partitionId: "partition-1",
  tenantId: "tenant-1",
  worldId: "world-1",
  timelineId: "timeline-1",
  revision: 7n,
  simulationTime: 120_000n,
  weather: { rainIntensity: 0 },
  spatialFrames: [],
  entities: [{ objectId: "object-1", coordinates: [3n, -4n] }],
} as unknown as WorldState;
const item = (objectId: string, dueAt: bigint) => ({
  id: `decision:${objectId}`,
  tenantId: "tenant-1",
  worldId: "world-1",
  timelineId: "timeline-1",
  ownerPartitionId: "partition-1",
  dueAt,
  priority: 10,
  tieBreakKey: objectId,
  kind: "world.decision",
  payloadVersion: 1,
  payload: { schemaVersion: 1, objectId },
  idempotencyKey: `decision:${objectId}:${dueAt}`,
  catchUpClass: "exact",
});
const schedules = [
  item("object-1", 180_000n),
  item("object-2", 240_000n),
] as unknown as ScheduleQueue<WorldScheduledPayload>;
const encoded = encodePartitionState({ state, schedules, randomState: '[1,["array",[]]]' });

it("round-trips a stored partition document and keeps the simulator's state hash", () => {
  const stored = JSON.parse(JSON.stringify(encoded.document)) as readonly unknown[];
  const decoded = decodePartitionState({ ...encoded, document: stored });
  expect(worldStateHash(decoded.state)).toBe(encoded.stateHash);
  expect(encodePartitionState(decoded).documentHash).toBe(encoded.documentHash);
  // A state stored before issue 1964 carries the SHA-256 of its physical part, and still verifies.
  expect(encoded.stateHash).not.toBe(previousWorldStateHash(state));
  const previous = { ...encoded, document: stored, stateHash: previousWorldStateHash(state) };
  expect(decodePartitionState(previous).state).toEqual(decoded.state);
});

it("reports tampered documents, state hashes, revisions and schedule rows", () => {
  const reason = (input: Parameters<typeof decodePartitionState>[0]) => {
    try {
      decodePartitionState(input);
    } catch (error) {
      if (error instanceof PartitionStateIntegrityError) return error.reason;
      throw error;
    }
    return "verified";
  };
  const tampered = JSON.parse(
    JSON.stringify(encoded.document).replace("world-1", "world-2"),
  ) as readonly unknown[];
  expect(reason({ ...encoded, document: tampered })).toBe("document-hash-mismatch");
  // A row is outside the document and its hash: the state hash is what covers it.
  const [thing, ...ranks] = encoded.rows;
  const moved = JSON.parse(JSON.stringify(thing).replace('"-4"', '"-5"')) as typeof thing;
  expect(moved).not.toEqual(thing);
  expect(reason({ ...encoded, rows: [moved!, ...ranks] })).toBe("state-hash-mismatch");
  expect(reason({ ...encoded, rows: ranks })).toBe("state-hash-mismatch");
  // SQL finds a thing by its row's key, which the rebuilt state and its hash leave out.
  expect(reason({ ...encoded, rows: [{ ...thing!, key: "object-2" }, ...ranks] })).toBe(
    "malformed-document",
  );
  expect(reason({ ...encoded, stateHash: "0".repeat(64) })).toBe("state-hash-mismatch");
  expect(reason({ ...encoded, revision: 8n })).toBe("revision-mismatch");
  const [first, second] = encoded.schedules;
  expect(
    reason({ ...encoded, schedules: [first!, { ...second!, itemHash: "0".repeat(64) }] }),
  ).toBe("schedule-mismatch");
});

// Only the fields the read records take: the actor, revision, time and the named refs.
const readTrace = (beliefRefs: string[], memoryRefs: string[]) =>
  ({
    objectId: "actor-1",
    inputRevision: 3n,
    simulationTime: 2000n,
    beliefRefs,
    memoryRefs,
  }) as unknown as DecisionTrace;

const readCognition = {
  schemaVersion: 1,
  source: "scripted",
  entries: [
    {
      ref: "scripted:memory",
      kind: "memory",
      actorId: "actor-1",
      targetObjectId: "target-1",
      value: 4000,
      effectiveAt: 1000n,
    },
  ],
} as unknown as ScriptedCognitionState;

it("leaves beliefs about things that have gone out of the record of birth it joins", () => {
  const [entry] = readCognition.entries;
  const about = (ref: string, targetObjectId: string) => ({ ...entry!, ref, targetObjectId });
  const here = about("scripted:here", "object-1");
  const born = { ...readCognition, entries: [about("scripted:gone", "object-0"), here] };
  const cognition = encodePartitionCognition({ ...state, scriptedCognition: born } as never)!;
  expect(decodePartitionState(encoded, cognition).state.scriptedCognition?.entries).toEqual([here]);
});

it("values the refs the cognition holds and records any other named ref without a value", () => {
  // A kernel other than the Wave 1 one may name refs the cognition does not hold; its command
  // still commits, and the record says what the decision named.
  const records = routineCognitionReads(
    [readTrace([], []), readTrace(["sentinel:belief"], ["scripted:memory"])],
    readCognition,
  );
  expect(records.map((record) => record.draftIndex)).toEqual([1]);
  const document = decodeCanonicalNode(records[0]?.document) as { reads: unknown };
  expect(document.reads).toEqual([
    {
      ref: "scripted:memory",
      kind: "memory",
      targetObjectId: "target-1",
      value: 4000,
      effectiveAt: 1000n,
    },
    { ref: "sentinel:belief", kind: "belief" },
  ]);
});
