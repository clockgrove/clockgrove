// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.1
// test-claim: Canonical death revises only observed existing ties, preserves history and freezes
//   dead outgoing ties
import { decodeOpaqueId, decodeRelationshipRevised, type SimTimeMs } from "@clockgrove/contracts";
import {
  createWorldState,
  LIFECYCLE_MAX_LINEAGE,
  moveDeadToLineage,
  replayWorldEvents,
  type WorldEvent,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  DEFAULT_BELIEF_POLICY,
  DEFAULT_RELATIONSHIP_POLICY,
  foldWorldCognition,
  type RelationshipHistoryRevision,
  relationshipIdOf,
  reviseRelationship,
  type WorldPerceptionPolicy,
} from "../src/index.js";
import { FOUNDERS_SPEC, lifeChain, lifeWorld } from "./lifecycle.scenario.js";

it("canonical death revises an observer's existing tie once and freezes the dead owner's ties", async () => {
  const initial = await lifeWorld({
    ...FOUNDERS_SPEC,
    actors: [
      ["a-resident", null],
      ["b-resident", null],
      ["c-resident", null],
    ],
    founderBornAt: { "a-resident": -2000 },
    lifecycle: { ...FOUNDERS_SPEC.lifecycle, conceptionChance: 0 },
  });
  const run = lifeChain(initial, "death-relationships", 10001n);
  const scope = { worldId: initial.state.worldId, timelineId: initial.state.timelineId };
  const policy: WorldPerceptionPolicy = {
    policyVersion: "death-proof@1",
    actors: ["a-resident", "b-resident"],
    modality: "sight",
    modalities: {},
    policy: {
      version: 3,
      modalities: [{ modality: "sight", range: 20000 }],
      access: [],
      attention: [],
      occlusions: [],
      subscribers: [],
      viewers: [],
    },
  };
  const history: RelationshipHistoryRevision[] = [
    ["b-resident", "a-resident"],
    ["c-resident", "a-resident"],
    ["a-resident", "b-resident"],
  ].map(([from, to]) => {
    const draft = reviseRelationship(
      [],
      {
        kind: "presence",
        fromActorId: from!,
        toActorId: to!,
        perceptionId: `seed:${from}`,
        sourceEventId: `arrival:${from}`,
        simulationTime: 0,
        sources: [
          { kind: "perception", id: `seed:${from}`, revision: 1 },
          { kind: "event", id: `arrival:${from}`, revision: 1 },
        ],
      },
      "familiarity",
      DEFAULT_RELATIONSHIP_POLICY,
      scope,
    );
    if (draft === undefined) throw new Error("seed edge missing");
    return { timelineId: scope.timelineId, payload: decodeRelationshipRevised(draft.payload) };
  });
  const sources = run.events.map((kernelEvent, index) => ({
    eventId: `death-event:${index}`,
    commandId: "death-relationships",
    kernelEvent: kernelEvent as WorldEvent,
  }));
  const fold = (
    rows: readonly RelationshipHistoryRevision[],
    relationshipPolicy = DEFAULT_RELATIONSHIP_POLICY,
    state = initial.state,
    events = sources,
    decayUntil = 10001,
    decayCommandId = "death-relationships",
  ) =>
    foldWorldCognition(
      state,
      events,
      policy,
      { policy: DEFAULT_BELIEF_POLICY, scope, history: [] },
      {
        policy: relationshipPolicy,
        scope,
        history: rows,
        decayUntil,
        decayCommandId,
      },
    );
  const result = fold(history);
  const revisions = result.relationships.map(({ draft }) =>
    decodeRelationshipRevised(draft.payload),
  );
  const overdue = fold(history, {
    ...DEFAULT_RELATIONSHIP_POLICY,
    decayIntervalMs: 5000,
  }).relationships.map(({ draft }) => decodeRelationshipRevised(draft.payload));
  expect(overdue.filter((row) => row.fromActorId === "b-resident")).toMatchObject([
    { cause: "decay", magnitude: 250, revision: 2, simulationTime: 5000 },
    { cause: "decay", magnitude: 0, revision: 3, simulationTime: 10000 },
    { cause: "death", magnitude: 0, revision: 4, simulationTime: 10000, reinforcedAt: 0 },
  ]);
  expect(revisions).toHaveLength(2);
  const observed = revisions.find((row) => row.fromActorId === "b-resident")!;
  expect(observed).toMatchObject({
    fromActorId: "b-resident",
    toActorId: "a-resident",
    cause: "death",
    magnitude: 500,
    reinforcedAt: 0,
    revision: 2,
    simulationTime: 10000,
  });
  expect(observed.evidence?.kind).toBe("death");
  expect(observed.provenance.sources).toContainEqual(
    expect.objectContaining({ kind: "perception" }),
  );
  const unseen = relationshipIdOf(scope.worldId, "c-resident", "a-resident", "familiarity");
  expect(revisions.map((row) => row.relationshipId)).not.toContain(unseen);
  const frozen = revisions.find((row) => row.fromActorId === "a-resident")!;
  expect(frozen).toMatchObject({
    cause: "owner-death",
    magnitude: 500,
    reinforcedAt: 0,
    simulationTime: 10000,
    evidence: null,
  });
  expect(frozen.provenance.sources).toEqual([expect.objectContaining({ kind: "event" })]);

  // Populate the existing lineage bound directly, as in the lifecycle cap proof, then use the
  // production compactor to evict this owner. The journal and relationship history outlive it.
  const lifecycle = result.state.lifecycle!;
  const dead = lifecycle.entries.find((entry) => entry.objectId === "a-resident")!;
  const archetypeId = result.state.entities.find(
    (entity) => entity.objectId === dead.objectId,
  )!.archetypeId;
  const firstMoved = moveDeadToLineage(result.state);
  const atBound = createWorldState({
    ...firstMoved,
    lifecycle: {
      ...firstMoved.lifecycle!,
      lineage: [
        { ...dead, gestation: null, death: dead.death!, archetypeId },
        ...Array.from({ length: LIFECYCLE_MAX_LINEAGE - 1 }, (_, index) => ({
          ...dead,
          objectId: decodeOpaqueId(
            `later-dead:${index.toString().padStart(String(LIFECYCLE_MAX_LINEAGE).length, "0")}`,
            "ObjectId",
          ),
          gestation: null,
          death: { ...dead.death!, diedAt: 10001n as SimTimeMs },
          archetypeId,
        })),
      ],
    },
  });
  const deathEvent = sources.find(
    ({ kernelEvent }) => kernelEvent.type === "lifecycle.died",
  )!.kernelEvent;
  const simultaneous = [
    ...sources.slice(0, sources.findIndex((s) => s.kernelEvent === deathEvent) + 1),
    {
      eventId: "second-death",
      commandId: "death-relationships",
      kernelEvent: {
        ...deathEvent,
        payload: { ...deathEvent.payload, objectId: "b-resident" },
      } as WorldEvent,
    },
  ];
  const together = fold(history, DEFAULT_RELATIONSHIP_POLICY, initial.state, simultaneous);
  expect(
    together.relationships
      .map(({ draft }) => decodeRelationshipRevised(draft.payload))
      .filter((r) => r.fromActorId === "b-resident"),
  ).toMatchObject([
    { cause: "death", revision: 2 },
    { cause: "owner-death", revision: 3 },
  ]);
  const page = fold(
    history,
    DEFAULT_RELATIONSHIP_POLICY,
    initial.state,
    simultaneous.slice(0, -1),
    10000,
  );
  const remaining = fold(
    [
      ...history,
      ...page.relationships.map(({ draft }) => ({
        timelineId: scope.timelineId,
        payload: decodeRelationshipRevised(draft.payload),
      })),
    ],
    DEFAULT_RELATIONSHIP_POLICY,
    page.state,
    simultaneous.slice(-1),
  );
  expect(new Set(together.relationships)).toEqual(
    new Set([...page.relationships, ...remaining.relationships]),
  );
  const laterDeath = {
    ...deathEvent,
    simulationTime: 10001n,
    payload: { ...deathEvent.payload, objectId: "c-resident" },
  } as WorldEvent;
  const evicted = createWorldState(moveDeadToLineage(replayWorldEvents(atBound, [laterDeath])));
  expect(evicted.lifecycle!.lineage).toHaveLength(LIFECYCLE_MAX_LINEAGE);
  expect(evicted.lifecycle!.lineage!.some((entry) => entry.objectId === "a-resident")).toBe(false);
  expect(evicted.entities.some((entity) => entity.objectId === "a-resident")).toBe(false);
  const persisted = [
    ...history,
    ...revisions.map((payload) => ({
      timelineId: scope.timelineId,
      payload: decodeRelationshipRevised(payload),
    })),
  ];
  const afterEviction = fold(
    persisted.filter(({ payload }) => payload.fromActorId === "a-resident"),
    DEFAULT_RELATIONSHIP_POLICY,
    evicted,
    [],
    DEFAULT_RELATIONSHIP_POLICY.decayIntervalMs * 2,
    "after-eviction",
  );
  expect(afterEviction.relationships).toEqual([]);
  expect(fold(persisted).relationships).toEqual([]);
});
