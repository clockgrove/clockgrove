// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.1
// test-claim: Bounds referee marks by visitor permissions and local physics and rejects
//   model-supplied world edits
import type { EventId, ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  decideVisitorReferee,
  decideVisitorRefereeFound,
  decideVisitorSense,
  decideVisitorUse,
  emptyVisitorSenses,
  type MobilityState,
  replayVisitorReferee,
  type VisitorMap,
  visitorRefereeChoices,
} from "../src/index.js";
import { FOUNDERS_SPEC, lifeWorld } from "./lifecycle.scenario.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

const spaceId = "zone" as SpaceId;
const personaId = "ada" as WorldPersonaId;
const visitor = { personaId, spaceId, senses: emptyVisitorSenses };
const pair = { toolId: "hammer" as ObjectId, targetId: "desk" as ObjectId };
const cause = "scratch" as EventId;
const label = (id: string) => ({ id, name: id, description: id });
const tool = { ...label("hammer"), toolUses: ["strike"] } as const;
const desk = { ...label("desk"), targetUses: ["strike"], visitorUses: ["strike"] } as const;
const policy: VisitorMap = {
  entrySpaceId: spaceId,
  spaces: [{ ...label(spaceId), exits: [] }],
  entities: [tool, desk],
};
const physics = {
  movable: true,
  mass: 500,
  material: "oak",
  shape: "box",
  breakable: false,
} as const;
const scratch = { kind: "mark", grade: 1 };

it("records only the proposed weaker mark even when a strike would break the target", async () => {
  const {
    partition: { state },
  } = await spatialFixture([
    mover("hammer", [0n, 0n], { physics: { ...physics, material: "steel" } }),
    mover("desk", [0n, 0n], {
      physics: { ...physics, breakable: true },
      useCondition: { opened: true },
    }),
  ]);
  const current: MobilityState = { state, possessions: [] };
  expect(
    decideVisitorReferee(policy, current, visitor, pair, cause, { ...scratch, grade: 3 }),
  ).toEqual({
    changed: false,
    state,
    reason: "A mark that deep would break the target.",
  });
  const reason = "It only breaks in the dark.";
  const guarded: VisitorMap = {
    ...policy,
    stateConditions: [{ entityId: "desk", state: "broken", dark: true, reason }],
  };
  expect(decideVisitorUse(guarded, current, visitor, { ...pair, use: "strike" })).toEqual({
    ok: false,
    code: "state-condition",
    reason,
  });
  expect(visitorRefereeChoices(guarded, current, visitor, pair)).toEqual({
    ok: true,
    spaceId,
    conditions: [{ thing: "target", state: "broken", dark: true, reason }],
    offers: [scratch, { kind: "mark", grade: 2 }],
  });
  expect(decideVisitorReferee(guarded, current, visitor, pair, cause, { kind: "destroy" })).toEqual(
    {
      changed: false,
      state,
      code: "state-condition",
      reason,
    },
  );
  expect(decideVisitorReferee(guarded, current, visitor, pair, cause, scratch).changed).toBe(true);
  const result = decideVisitorReferee(policy, current, visitor, pair, cause, scratch);
  if (!result.changed) throw new Error(result.reason);
  const condition = { opened: true, mark: 1, damageEventId: "scratch" };
  const physical = { ...pair, spaceId, condition } as const;
  expect(result.transition).toEqual({ ...physical, personaId });
  const expected = {
    ...state,
    entities: state.entities.map((e) =>
      e.objectId === "desk" ? { ...e, useCondition: condition } : e,
    ),
  };
  expect(result.state).toEqual(expected);
  expect(replayVisitorReferee(state, result.transition)).toEqual(expected);
  expect(
    decideVisitorReferee(
      policy,
      { state: result.state, possessions: [] },
      visitor,
      pair,
      "other" as EventId,
      scratch,
    ),
  ).toEqual({
    changed: false,
    state: expected,
    reason: "The existing mark is at least that strong.",
  });

  // A bandage holds the wound it was put on: a deeper one is open again.
  const bandaged = result.state.entities.map((e) =>
    e.objectId === "desk" ? { ...e, useCondition: { mark: 1 as const, bound: true as const } } : e,
  );
  const deeper = decideVisitorReferee(
    policy,
    { state: { ...result.state, entities: bandaged }, possessions: [] },
    visitor,
    pair,
    "deeper" as EventId,
    { ...scratch, grade: 2 },
  );
  expect(deeper.changed && deeper.transition.condition).toEqual({
    mark: 2,
    damageEventId: "deeper",
  });
});

it("rejects gold, teleportation and edits outside the allowed local mark", async () => {
  const {
    partition: { state },
  } = await spatialFixture([
    mover("hammer", [0n, 0n], { physics }),
    mover("desk", [0n, 0n], { physics }),
  ]);
  const current: MobilityState = { state, possessions: [] };
  const before = structuredClone(current);
  for (const proposal of [
    { kind: "nothing" },
    { kind: "create", objectId: "coin" },
    { ...scratch, material: "gold" },
    { ...scratch, spaceId: "tower" },
    { ...scratch, holder: personaId },
    { ...scratch, beliefs: [] },
    { ...scratch, targetId: "chair" },
    { ...scratch, damageEventId: "fake" },
    { ...scratch, grade: 1.5 },
  ]) {
    const result = decideVisitorReferee(policy, current, visitor, pair, cause, proposal);
    expect(result).toEqual({
      changed: false,
      state: before.state,
      reason: "That action has no supported effect here.",
    });
  }
  expect(
    decideVisitorReferee(policy, current, visitor, pair, cause, { kind: "mark", grade: 3 }),
  ).toEqual({
    changed: false,
    state: before.state,
    reason: "The tool cannot leave a mark that strong.",
  });
  const refused = (map: VisitorMap, snapshot: MobilityState) => {
    const result = decideVisitorReferee(map, snapshot, visitor, pair, cause, scratch);
    expect(result.changed).toBe(false);
    expect(result.state).toBe(snapshot.state);
  };
  refused({ ...policy, entities: [tool, { ...desk, visitorUses: [] }] }, current);
  refused({ ...policy, entities: [tool, { ...desk, discoverBy: "touch" }] }, current);
  refused(policy, {
    state,
    possessions: [{ objectId: pair.targetId, holder: { kind: "persona", personaId } }],
  });
  refused(policy, {
    state: {
      ...state,
      entities: state.entities.map((e) =>
        e.objectId === "desk" ? { ...e, spaceId: "tower" as SpaceId } : e,
      ),
    },
    possessions: [],
  });
  expect(current).toEqual(before);
});

it("replays a lethal ruling only for a marked living strike target", async () => {
  const { state, template } = await lifeWorld(FOUNDERS_SPEC);
  const lifecycle = template.pack.pack.policy.lifecycle!;
  const target = state.entities.find((e) => e.objectId === "b-resident")!;
  const spaceId = target.spaceId;
  const pair = { toolId: "a-resident" as ObjectId, targetId: target.objectId };
  const current = {
    state: {
      ...state,
      entities: state.entities.map((e) => ({
        ...e,
        physics: { ...physics, mass: 800 },
      })),
    },
    possessions: [],
  };
  const decide = (irreversible: boolean, snapshot: MobilityState = current, policy = lifecycle) =>
    decideVisitorReferee(
      {
        entrySpaceId: spaceId,
        spaces: [{ ...label(spaceId), exits: [] }],
        entities: [
          { ...tool, id: pair.toolId },
          { ...desk, id: pair.targetId, irreversible },
        ],
      },
      snapshot,
      { ...visitor, spaceId },
      pair,
      cause,
      { kind: "kill" },
      policy,
    );
  expect(decide(false).changed).toBe(false);
  expect(
    decide(true, current, {
      ...lifecycle,
      kinds: lifecycle.kinds.map((kind) => ({ ...kind, archetypes: ["other"] })),
    }),
  ).toMatchObject({ changed: false, reason: "This strike cannot end the target's life." });
  expect(
    decide(true, {
      ...current,
      state: {
        ...current.state,
        entities: current.state.entities.map((e) =>
          e.objectId === pair.toolId
            ? { ...e, physics: { ...physics, mass: 100 } }
            : e.objectId === pair.targetId
              ? { ...e, useCondition: { mark: 3 } }
              : e,
        ),
      },
    }),
  ).toMatchObject({ changed: false, reason: "The tool cannot leave a mark that strong." });
  const ruling = decide(true);
  if (!ruling.changed) throw new Error(ruling.reason);
  expect(ruling.transition.killed).toBe(true);
  const after = replayVisitorReferee(current.state, ruling.transition);
  expect(after.wellbeing?.entries.find((e) => e.objectId === target.objectId)).toMatchObject({
    health: 0,
    healthRemainder: 0n,
  });
  expect(after.entities.find((e) => e.objectId === target.objectId)?.lifecycle).toEqual({
    status: "dead",
  });
  expect(after.lifecycle?.entries.find((e) => e.objectId === target.objectId)?.death).toMatchObject(
    { cause: "health", diedAt: 0n },
  );
});

it("rechecks a discovery against the sound source even when the visitor room stays dark", async () => {
  const {
    partition: { state },
  } = await spatialFixture([
    mover("hammer", [0n, 0n], { physics }),
    mover("desk", [0n, 0n], { physics }),
    mover("chime", [0n, 0n], { physics }),
    mover("bell", [0n, 0n], { physics }),
  ]);
  const reason = "Wait for the chime.";
  const map: VisitorMap = {
    ...policy,
    spaces: [
      { ...label(spaceId), dark: true, exits: [] },
      { ...label("hall"), exits: [] },
    ],
    entities: [
      tool,
      desk,
      { ...label("chime"), article: "a", discoverBy: "listen" },
      label("bell"),
    ],
    standingSounds: [
      {
        id: "ring",
        entityId: "bell",
        radius: 1,
        silentWhenLit: true,
        description: "Ring",
        stopped: "Stopped",
        returned: "Resumed",
      },
    ],
    stateConditions: [
      { entityId: "chime", state: "found", actions: ["referee", "touch"], soundId: "ring", reason },
      { entityId: "chime", state: "marked", dark: false, reason: "Wait for daylight." },
    ],
  };
  const current = { state, possessions: [] };
  const proposal = { kind: "found", thing: "hidden-3" };
  expect(visitorRefereeChoices(map, current, visitor, pair)).toEqual({
    ok: true,
    spaceId,
    conditions: [
      { thing: "hidden-3", state: "found", actions: ["referee", "touch"], soundId: "ring", reason },
      { thing: "hidden-3", state: "marked", dark: false, reason: "Wait for daylight." },
    ],
    offers: [scratch, { kind: "mark", grade: 2 }, proposal],
  });
  const fact = { kind: "discovered", personaId, objectId: "chime" };
  expect(decideVisitorRefereeFound(map, current, visitor, proposal)).toEqual({
    changed: true,
    fact,
    found: { id: "visitor-object-2", name: "chime", article: "a" },
  });
  expect(decideVisitorSense(map, current, visitor, { kind: "listen" })).toEqual({
    ok: false,
    code: "state-condition",
    reason,
  });
  expect(decideVisitorSense(map, current, visitor, { kind: "touch" })).toMatchObject({
    ok: true,
    facts: [fact],
  });
  const silenced = {
    ...current,
    state: {
      ...state,
      entities: state.entities.map((e) =>
        e.objectId === "bell" ? { ...e, spaceId: "hall" as SpaceId } : e,
      ),
    },
  };
  expect(decideVisitorRefereeFound(map, silenced, visitor, proposal)).toEqual({
    changed: false,
    code: "state-condition",
    reason,
  });
});
