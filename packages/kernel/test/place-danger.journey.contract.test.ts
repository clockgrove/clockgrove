// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: Elapsed danger warns privately, confirmation binds recovery, and possessions follow the declared split.
import type { EventId, ObjectId, SpaceId } from "@clockgrove/contracts";
import {
  applyVitals,
  createWorldState,
  elapsedVitals,
  personaHolder,
  reducePersonEvent,
  type VisitorIdentity,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { placeBody, visitorsOf } from "../src/visitor/bodies.js";
import { decideBodyAction } from "../src/visitor/families/care.js";
import type { VisitorMap } from "../src/visitor/map.js";
import { applyPlayerCare, observePlayer } from "../src/visitor/player-care.js";
import { playerDangerWarnings, settlePlayerNeeds } from "../src/visitor/player-needs.js";
import { advanceInput, applyCommand, COMFORT_SPEC, wellbeingWorld } from "./wellbeing.scenario.js";

const person = (id: string) =>
  ({
    principalId: id,
    worldMembershipId: "member-" + id,
    personaId: "persona-" + id,
  }) as VisitorIdentity;
const player = person("player"),
  friend = person("friend");
const room = "zone" as SpaceId,
  hut = "hut" as SpaceId;
const clock = "clock" as EventId;
const dangers = [
  {
    spaceId: room,
    warnings: [
      { afterMs: 0, text: "Smoke." },
      { afterMs: 500, text: "Leave!" },
    ],
    fatalAfterMs: 1000,
  },
];
const setback = { wakeSpaceId: hut, drop: ["lamp"], extinguish: true, healthCost: 2500 };
const map = {
  game: { harm: true },
  playerNeeds: { dangers },
  entrySpaceId: room,
  spaces: [room, hut].map((id) => ({ id, name: id, description: "", exits: [] })),
  entities: [],
} as const;
const body = (state: WorldState, who = player) => visitorsOf(state).body(who)!;
const fatal = { kind: "fatal", agree: ["harm", "fatal"] } as const;

async function setup(policy: Pick<VisitorMap, "playerNeeds"> = map) {
  const world = await wellbeingWorld({ ...COMFORT_SPEC, hunger: 0 });
  const state = placeBody(
    world.state,
    player,
    { kind: "joined", spaceId: room },
    "join" as EventId,
    policy,
  );
  const schedules = new Map([[state.simulationTime, world.schedules]]);
  function advance(before: WorldState, time: bigint, rules?: typeof dangers) {
    const start = { ...world, state: before, schedules: schedules.get(before.simulationTime)! };
    const run = applyCommand(start, advanceInput(start, "advance-" + time, time));
    schedules.set(run.world.state.simulationTime, run.world.schedules);
    return settlePlayerNeeds(
      before,
      run.world.state,
      world.template.pack.pack.policy,
      clock,
      rules,
    );
  }
  return { state, advance, attribution: world.template.attribution };
}

it("leaves ordinary elapsed records unchanged", async () => {
  const { state, advance } = await setup({ playerNeeds: {} });
  const end = advance(state, 1000n);
  expect(elapsedVitals(end.visitors!)).toEqual([
    {
      hunger: 5,
      hungerRemainder: 0n,
      thirst: 5,
      thirstRemainder: 0n,
      wetness: 0,
      wetnessRemainder: 0n,
      health: 10000,
      healthRemainder: 0n,
      integratedAt: 1000n,
    },
  ]);
});

it("resets exposure for both bearers when a joint carry leaves danger", async () => {
  const { state, advance, attribution } = await setup();
  const joined = placeBody(
    state,
    friend,
    { kind: "joined", spaceId: room },
    "friend" as EventId,
    map,
  );
  const warned = advance(joined, 900n, dangers);
  const { pose, archetypeId } = state.entities[0]!;
  const objectId = "chest" as ObjectId;
  const by = personaHolder(player.personaId);
  const bearers = [by, personaHolder(friend.personaId)];
  const lifted = createWorldState({
    ...warned,
    entities: [...warned.entities, { objectId, spaceId: room, pose, archetypeId }].sort((a, b) =>
      a.objectId < b.objectId ? -1 : 1,
    ),
    lifts: [{ objectId, people: 2, bearers, asked: [], up: true }],
  });
  function carry(before: WorldState, fromSpaceId: SpaceId, spaceId: SpaceId, exit: string) {
    const { tenantId, worldId, timelineId, partitionId, simulationTime } = before;
    return reducePersonEvent(before, {
      tenantId,
      worldId,
      timelineId,
      partitionId,
      simulationTime,
      attribution,
      policyVersions: {},
      schemaVersion: 1,
      type: "lift.carried",
      payload: { by, bearers, objectId, fromSpaceId, spaceId, exit, pose },
    });
  }
  const away = carry(lifted, room, hut, "out");
  for (const row of elapsedVitals(away.visitors!)) expect(row).not.toHaveProperty("exposureMs");
  const back = advance(carry(away, hut, room, "in"), 1000n, dangers);
  for (const who of [player, friend]) {
    expect(body(warned, who).needs?.exposureMs).toBe(900);
    expect(body(away, who).spaceId).toBe(hut);
    expect(body(back, who).needs).toMatchObject({ health: 10000, exposureMs: 100 });
  }
});

it("tracks exposure across elapsed events, replay and same-clock reentry", async () => {
  const { state, advance } = await setup();
  expect(playerDangerWarnings(undefined, body(state), dangers)).toEqual(["Smoke."]);
  const joined = placeBody(
    state,
    friend,
    { kind: "joined", spaceId: room },
    "friend" as EventId,
    map,
  );
  const early = advance(joined, 499n, dangers);
  expect(playerDangerWarnings(body(state), body(early), dangers)).toEqual([]);
  const warned = advance(early, 500n, dangers);
  expect(playerDangerWarnings(body(early), body(warned), dangers)).toEqual(["Leave!"]);
  expect(body(warned).needs?.health).toBe(10000);
  const away = placeBody(
    warned,
    friend,
    { kind: "moved", fromSpaceId: room, spaceId: hut, exit: "out" },
    "away" as EventId,
  );
  const back = placeBody(
    away,
    friend,
    { kind: "moved", fromSpaceId: hut, spaceId: room, exit: "in" },
    "back" as EventId,
  );
  expect(body(back, friend).needs).not.toHaveProperty("exposureMs");
  expect(playerDangerWarnings(body(away, friend), body(back, friend), dangers)).toEqual(["Smoke."]);
  const end = advance(back, 1000n, dangers);
  expect(body(end).needs).toMatchObject({ health: 0, healthRemainder: 0n, exposureMs: 1000 });
  expect(body(end).needs?.thresholds).toMatchObject({
    critical: { entered: true, at: 1000n },
    fatal: { entered: true, at: 1000n },
  });
  expect(body(end).needs?.diedBy).toBeUndefined();
  expect(body(end, friend).needs).toMatchObject({ health: 10000, exposureMs: 500 });
  expect(applyVitals(back.visitors!, elapsedVitals(end.visitors!), 500n, 1000n)).toEqual(
    end.visitors,
  );
  const long = advance(state, 2000n, dangers);
  expect(playerDangerWarnings(body(state), body(long), dangers)).toEqual(["Leave!"]);
  expect(body(long).needs).toEqual(body(advance(end, 2000n, dangers)).needs);
});

it("requires personal confirmation and otherwise leaves final death visible at the fall", async () => {
  const { state, advance } = await setup();
  const atRisk = advance(
    placeBody(state, friend, { kind: "joined", spaceId: room }, "friend" as EventId, map),
    1000n,
    dangers,
  );
  const ask = decideBodyAction(atRisk, map, player, fatal, clock);
  if (ask.ok || ask.code !== "confirm-fatal") throw new Error("missing warning");
  expect(
    applyPlayerCare(atRisk, map, friend, player, "fatal", clock, {
      player,
      agreed: fatal.agree,
      warning: ask.warning,
    }).ok,
  ).toBe(false);
  expect(decideBodyAction(atRisk, map, friend, fatal, clock, ask.warning).ok).toBe(false);
  const end = decideBodyAction(atRisk, map, player, fatal, clock, ask.warning);
  if (!end.ok) throw new Error(end.code);
  expect(body(end.state)).toMatchObject({ spaceId: room, needs: { diedBy: clock } });
  expect(observePlayer(end.state, map, friend, player)?.dead).toBe(true);
});

it("binds setback terms and separates dropped and kept lights at the fall", async () => {
  const { state, advance } = await setup();
  const { pose, archetypeId } = state.entities[0]!;
  const heldBy = { kind: "persona", personaId: player.personaId } as const;
  const things = ["lamp", "torch"].map((id) => ({
    objectId: id as ObjectId,
    spaceId: room,
    pose,
    archetypeId,
    heldBy,
    burning: true as const,
  }));
  const loaded = createWorldState({
    ...state,
    entities: [...state.entities, ...things].sort((a, b) => (a.objectId < b.objectId ? -1 : 1)),
  });
  const risk = advance(loaded, 1000n, dangers);
  const act = (
    rule: NonNullable<NonNullable<VisitorMap["playerNeeds"]>["setback"]>,
    warning?: string,
    before = risk,
  ) =>
    decideBodyAction(
      before,
      { ...map, playerNeeds: { dangers, setback: rule } },
      player,
      fatal,
      clock,
      warning,
      pose.frameId,
    );
  const ask = act(setback);
  if (ask.ok || ask.code !== "confirm-fatal") throw new Error("missing warning");
  expect(act({ ...setback, healthCost: 0 }, ask.warning).ok).toBe(false);
  const end = act(setback, ask.warning);
  if (!end.ok) throw new Error(end.code);
  expect(end.state.revision).toBe(risk.revision + 1n);
  expect(body(end.state)).toMatchObject({
    spaceId: hut,
    needs: { health: 7500, healthRemainder: 0n },
  });
  expect(body(end.state).needs).not.toHaveProperty("exposureMs");
  expect(body(end.state).needs).not.toHaveProperty("diedBy");
  const lamp = end.state.entities.find((e) => e.objectId === "lamp")!;
  expect(lamp.spaceId).toBe(room);
  expect(lamp.heldBy).toBeUndefined();
  expect(end.state.entities.find((e) => e.objectId === "torch")).toMatchObject({
    spaceId: hut,
    heldBy,
  });
  expect(visitorsOf(end.state).burning()).toEqual([]);
  const all = { ...setback, drop: "all" as const, extinguish: false };
  const second = act(all);
  if (second.ok || second.code !== "confirm-fatal") throw new Error("missing warning");
  const dropped = act(all, second.warning);
  if (!dropped.ok) throw new Error(dropped.code);
  expect(dropped.state.revision).toBe(risk.revision + 1n);
  const empty = advance(state, 1000n, dangers);
  const prompt = act(all, undefined, empty);
  if (prompt.ok || prompt.code !== "confirm-fatal") throw new Error("missing warning");
  const returned = act(all, prompt.warning, empty);
  if (!returned.ok) throw new Error(returned.code);
  expect(returned.state.revision).toBe(empty.revision);
  expect(visitorsOf(dropped.state).burning()).toEqual(["lamp", "torch"]);
  for (const light of things) {
    const item = dropped.state.entities.find((e) => e.objectId === light.objectId)!;
    expect(item.spaceId).toBe(room);
    expect(item.heldBy).toBeUndefined();
  }
});

it("drops nested cargo from a kept bag and puts out carried fires only", async () => {
  const { state, advance } = await setup();
  const risk = advance(state, 1000n, dangers);
  const { pose, archetypeId } = state.entities[0]!;
  const heldBy = personaHolder(player.personaId);
  const cargo = (id: string, parent?: string) => ({
    objectId: id as ObjectId,
    spaceId: room,
    pose,
    archetypeId,
    containment: {
      kind: "object" as const,
      capacity: 4,
      ...(parent && { containerId: parent as ObjectId }),
    },
  });
  const things = [
    { ...cargo("bag"), heldBy },
    cargo("pouch", "bag"),
    cargo("box", "pouch"),
    { ...cargo("lamp", "box"), burning: true as const },
    cargo("torch", "bag"),
    cargo("hearth"),
  ];
  const flame = {
    heat: "burning",
    wetness: "dry",
    burnt: 1,
    was: "cold",
    by: player.personaId,
  } as const;
  const loaded = createWorldState({
    ...risk,
    entities: [...risk.entities, ...things].sort((a, b) => (a.objectId < b.objectId ? -1 : 1)),
    elements: {
      integratedAt: risk.simulationTime,
      intervalMs: 1000n,
      fire: true,
      water: [],
      covered: [],
      spilled: [],
      fuels: ["box", "hearth", "torch"].map((id) => ({
        id,
        material: "wood" as const,
        sealed: [],
        declared: true,
        unburnable: false,
      })),
      things: { box: flame, torch: flame, hearth: flame },
    },
  });
  const act = (extinguish: boolean, warning?: string) =>
    decideBodyAction(
      loaded,
      {
        ...map,
        playerNeeds: {
          dangers,
          setback: { ...setback, drop: ["box", "lamp", "hearth"], extinguish },
        },
      },
      player,
      fatal,
      clock,
      warning,
      pose.frameId,
    );
  function confirm(extinguish: boolean) {
    const ask = act(extinguish);
    if (ask.ok || ask.code !== "confirm-fatal") throw new Error("missing warning");
    const end = act(extinguish, ask.warning);
    if (!end.ok) throw new Error(end.code);
    return end.state;
  }
  const recovered = confirm(true);
  const item = (id: string) => recovered.entities.find((e) => e.objectId === id)!;
  expect(item("bag")).toMatchObject({ spaceId: hut, heldBy });
  expect(item("pouch")).toMatchObject({ spaceId: hut, containment: { containerId: "bag" } });
  expect(item("torch")).toMatchObject({ spaceId: hut, containment: { containerId: "bag" } });
  expect(item("box").spaceId).toBe(room);
  expect(item("box").containment).toEqual({ kind: "object", capacity: 4 });
  expect(item("box").heldBy).toBeUndefined();
  expect(item("lamp")).toMatchObject({ spaceId: room, containment: { containerId: "box" } });
  expect(visitorsOf(recovered).burning()).toEqual([]);
  const out = { heat: "charred", wetness: "dry" };
  expect(recovered.elements?.things).toEqual({ box: out, torch: out, hearth: flame });
  const lit = confirm(false);
  expect(lit.elements?.things).toEqual({ box: flame, torch: flame, hearth: flame });
  expect(visitorsOf(lit).burning()).toEqual(["lamp"]);
});
