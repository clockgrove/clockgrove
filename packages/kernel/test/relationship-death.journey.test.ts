import { decodeRelationshipRevised } from "@clockgrove/contracts";
import type { WorldEvent } from "@clockgrove/domain";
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
  ) =>
    foldWorldCognition(
      initial.state,
      sources,
      policy,
      { policy: DEFAULT_BELIEF_POLICY, scope, history: [] },
      {
        policy: relationshipPolicy,
        scope,
        history: rows,
        decayUntil: 10001,
        decayCommandId: "death-relationships",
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
  expect(revisions).toHaveLength(1);
  expect(revisions[0]).toMatchObject({
    fromActorId: "b-resident",
    toActorId: "a-resident",
    cause: "death",
    magnitude: 500,
    reinforcedAt: 0,
    revision: 2,
    simulationTime: 10000,
  });
  expect(revisions[0]!.evidence?.kind).toBe("death");
  expect(revisions[0]!.provenance.sources).toContainEqual(
    expect.objectContaining({ kind: "perception" }),
  );
  expect(
    revisions.some(
      (row) =>
        row.relationshipId ===
        relationshipIdOf(scope.worldId, "c-resident", "a-resident", "familiarity"),
    ),
  ).toBe(false);
  expect(revisions.some((row) => row.fromActorId === "a-resident")).toBe(false);
  expect(
    fold([...history, ...revisions.map((payload) => ({ timelineId: scope.timelineId, payload }))])
      .relationships,
  ).toEqual([]);
});
