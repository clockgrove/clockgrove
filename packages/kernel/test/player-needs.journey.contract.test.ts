// test-tier: 0
// test-seconds: 3
// test-claim: Player bodies use resident arithmetic, clothing, local flames, absence, visible illness and consent.

import type { EventId, ObjectId, SpaceId } from "@clockgrove/contracts";
import {
  createWorldState,
  goneTo,
  reduceWorldEvent,
  type VisitorIdentity,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  placeBody,
  recordFlame,
  recordHolder,
  returnBody,
  stepOutBody,
  visitorsOf,
} from "../src/visitor/bodies.js";
import type { VisitorMap } from "../src/visitor/map.js";
import { applyPlayerCare, observePlayer } from "../src/visitor/player-care.js";
import { dressPlayer, playerCondition, settlePlayerNeeds } from "../src/visitor/player-needs.js";
import { worldContinuousAt } from "../src/world/continuous.js";
import { advanceInput, applyCommand, COMFORT_SPEC, wellbeingWorld } from "./wellbeing.scenario.js";

const person = (id: string) =>
  ({
    principalId: id,
    worldMembershipId: "member-" + id,
    personaId: "persona-" + id,
  }) as VisitorIdentity;
const player = person("player"),
  healer = person("healer");
const room = "zone" as SpaceId;
const coat = "coat" as ObjectId;
const event = (id: string) => id as EventId;
const map: VisitorMap & { harm: true } = {
  entrySpaceId: room,
  spaces: [{ id: room, name: "Room", description: "", exits: [] }],
  entities: [],
  harm: true,
  playerNeeds: { clothing: [coat], diagnosis: "aid" },
  knowHow: [{ id: "aid", name: "First aid", opens: [] }],
};
const facts = (state: WorldState) => visitorsOf(state).body(player)!.needs!;
function success(result: { ok: true; state: WorldState } | { ok: false; code: string }) {
  if (!result.ok) throw new Error(result.code);
  return result.state;
}

async function setup(urgentThirst = 5) {
  const world = await wellbeingWorld({
    ...COMFORT_SPEC,
    hunger: 0,
    wellbeing: { ...COMFORT_SPEC.wellbeing, urgentThirst },
  });
  const policy = world.template.pack.pack.policy;
  const { pose, archetypeId } = world.state.entities.find(
    (thing) => thing.objectId === "shelter-10000",
  )!;
  const initial = createWorldState({
    ...world.state,
    entities: [...world.state.entities, { objectId: coat, spaceId: room, pose, archetypeId }].sort(
      (a, b) => (a.objectId < b.objectId ? -1 : 1),
    ),
  });
  const one = placeBody(initial, player, { kind: "joined", spaceId: room }, event("join"), map);
  const state = placeBody(one, healer, { kind: "joined", spaceId: room }, event("join2"), map);
  const schedules = new Map([[state.simulationTime, world.schedules]]);
  function advance(before: WorldState, time: bigint) {
    const start = { ...world, state: before, schedules: schedules.get(before.simulationTime)! };
    const run = applyCommand(start, advanceInput(start, "advance-" + time, time));
    schedules.set(run.world.state.simulationTime, run.world.schedules);
    const replay = run.events.reduce(
      (s, e) => settlePlayerNeeds(s, reduceWorldEvent(s, e), policy, event("clock")),
      before,
    );
    const end = settlePlayerNeeds(before, run.world.state, policy, event("clock"));
    expect(facts(replay)).toEqual(facts(end));
    return end;
  }
  return { state, advance, policy };
}

it("uses resident time and retains fractional needs across replay and weather", async () => {
  const { state, advance, policy } = await setup();
  const end = advance(state, 1333n);
  expect(facts(end)).toMatchObject({
    hunger: 6,
    hungerRemainder: 665n,
    thirst: 6,
    thirstRemainder: 665n,
    health: 9500,
    healthRemainder: 500n,
  });
  const resident = worldContinuousAt(state, policy, end.simulationTime);
  const exposed = resident.needs.find((e) => e.objectId === "exposed-weather")!;
  const { objectId, ...wellbeing } = resident.wellbeing.find(
    (e) => e.objectId === exposed.objectId,
  )!;
  expect(objectId).toBe("exposed-weather");
  expect(facts(end)).toMatchObject({
    ...Object.fromEntries(
      exposed.needs.meters.flatMap((m) => [
        [m.name, m.value],
        [m.name + "Remainder", m.remainder],
      ]),
    ),
    ...wellbeing,
  });
  expect(playerCondition(end, policy, player)?.tired).toBe(true);
  const rainy = advance(state, 12000n);
  expect(facts(rainy)).toEqual(facts(advance(end, 12000n)));
  expect(facts(rainy).wetness).toBe(6000);
  expect(playerCondition(rainy, policy, player)?.cold).toBe(true);
  expect(playerCondition(rainy, policy, player)?.thresholds).toContainEqual({
    need: "cold",
    entered: true,
    at: "12000",
  });
  const held = recordHolder(rainy, coat, { kind: "persona", personaId: player.personaId });
  const warm = success(dressPlayer(held, map, player, coat, true));
  expect(playerCondition(warm, policy, player)?.thresholds).toContainEqual({
    need: "cold",
    entered: false,
    at: "12000",
  });
  const later = advance(held, 13000n);
  expect(facts(later).thresholds?.cold).toEqual({ entered: true, at: 12000n });
  const dressed = success(dressPlayer(later, map, player, coat, true));
  expect(facts(dressed).thresholds?.cold).toEqual({ entered: false, at: 13000n });
  const removed = success(dressPlayer(dressed, map, player, coat, false));
  expect(playerCondition(removed, policy, player)?.thresholds).toContainEqual({
    need: "cold",
    entered: true,
    at: "13000",
  });
  const settled = advance(removed, 14000n);
  expect(facts(settled).thresholds?.cold).toEqual({ entered: true, at: 13000n });
  const lit = recordFlame(settled, coat, true);
  expect(facts(lit).thresholds?.cold).toEqual({ entered: false, at: 14000n });
  expect(facts(recordFlame(lit, coat, false)).thresholds?.cold).toEqual({
    entered: true,
    at: 14000n,
  });
  const dry = await setup(125);
  const recovered = facts(dry.advance(dry.state, 24000n));
  expect(recovered.health).toBeGreaterThan(5000);
  expect(recovered.illness).toBe("clock");
  expect(recovered.illnessSigns).toEqual(["wet"]);
  expect(recovered.thresholds).toMatchObject({
    wet: { entered: false },
    uncomfortable: { entered: false },
    cold: { entered: false, at: 17001n },
    ill: { entered: true, at: 15334n },
    critical: { entered: false },
  });
});

it("only worn clothing and exposed nearby fire give warmth", async () => {
  const { state, advance, policy } = await setup();
  expect(dressPlayer(state, map, player, coat, true).ok).toBe(false);
  const held = recordHolder(state, coat, { kind: "persona", personaId: player.personaId });
  expect(playerCondition(held, policy, player)?.warm).toBe(false);
  const dressed = success(dressPlayer(held, map, player, coat, true));
  expect(facts(dressed).worn).toEqual([coat]);
  expect(facts(advance(dressed, 12000n)).wetness).toBe(0);
  const away = stepOutBody(dressed, player, event("out"), { steppedOutBody: "out" });
  expect(facts(returnBody(away, player)).worn).toEqual([]);
  const dropped = recordHolder(dressed, coat, null);
  expect(facts(dropped).worn).toEqual([]);
  const lit = recordFlame(dropped, coat, true);
  expect(facts(advance(lit, 12000n)).wetness).toBe(0);
  expect(playerCondition(recordFlame(lit, coat, false), policy, player)?.warm).toBe(false);
});

it("keeps a worn coat with its wearer only while shared inventory stays nearby", async () => {
  const { state, policy } = await setup();
  const twin = { ...person("twin"), personaId: player.personaId };
  const joined = placeBody(state, twin, { kind: "joined", spaceId: room }, event("twin"), map);
  const held = recordHolder(joined, coat, { kind: "persona", personaId: player.personaId });
  const dressed = success(dressPlayer(held, map, player, coat, true));
  expect(observePlayer(dressed, map, healer, player)?.worn).toEqual([coat]);
  const move = {
    kind: "moved",
    fromSpaceId: room,
    exit: "north",
    spaceId: "annex" as SpaceId,
  } as const;
  const carried = createWorldState({
    ...dressed,
    entities: dressed.entities.map((thing) =>
      thing.objectId === coat ? goneTo(thing, move.spaceId, thing.pose) : thing,
    ),
  });
  expect(playerCondition(carried, policy, player)?.warm).toBe(false);
  expect(observePlayer(carried, map, healer, player)?.worn).toEqual([]);
  expect(facts(placeBody(carried, player, move, event("walk"))).worn).toEqual([coat]);
  const apart = placeBody(carried, twin, move, event("walk"));
  expect(facts(apart).worn).toEqual([]);
  const redressed = success(dressPlayer(apart, map, twin, coat, true));
  expect(playerCondition(redressed, policy, twin)?.warm).toBe(true);
  expect(facts(stepOutBody(carried, twin, event("out"), { steppedOutBody: "out" })).worn).toEqual(
    [],
  );
  expect(facts(stepOutBody(dressed, twin, event("out"), { steppedOutBody: "out" })).worn).toEqual([
    coat,
  ]);
});

it("applies live, follow and suspended absence without back charge", async () => {
  const { state, advance } = await setup();
  for (const steppedOutBody of ["out", "follow", "live"] as const) {
    const away = stepOutBody(state, player, event("away"), { steppedOutBody }, healer);
    expect(visitorsOf(away).body(player)?.steppedOut?.mode).toBe(steppedOutBody);
    const back = returnBody(advance(away, 1000n), player);
    expect(facts(advance(back, 2000n)).hunger).toBe(steppedOutBody === "out" ? 5 : 10);
  }
});

it("shows signs but reserves diagnosis of injury, illness and treatment for know-how", async () => {
  const { state, advance } = await setup();
  const sick = advance(state, 5000n);
  expect(
    applyPlayerCare(sick, map, healer, player, "injure", event("blow"), {
      player: healer,
      agreed: ["harm"],
    }),
  ).toEqual({ ok: false, code: "no-harm" });
  const hurt = success(
    applyPlayerCare(sick, map, healer, player, "injure", event("blow"), {
      player,
      agreed: ["harm"],
    }),
  );
  expect(observePlayer(hurt, map, healer, player)).toEqual({
    worn: [],
    injured: true,
    ill: true,
    treated: false,
    dead: false,
  });
  const hidden = createWorldState({
    ...hurt,
    visitors: hurt.visitors!.map((body) =>
      body.personaId === player.personaId ? { ...body, coverId: coat } : body,
    ),
  });
  expect(observePlayer(hidden, map, healer, player)).toBeUndefined();
  const trained = createWorldState({
    ...hurt,
    visitors: hurt.visitors!.map((b) =>
      b.personaId === healer.personaId ? { ...b, knowHow: ["aid"] } : b,
    ),
  });
  expect(observePlayer(trained, map, healer, player)?.causes).toEqual({
    injury: "blow",
    illness: "clock",
  });
  expect(observePlayer(trained, { ...map, bodySenses: ["touch"] }, healer, player)).toBeUndefined();
  const well = success(applyPlayerCare(trained, map, healer, player, "treat", event("care")));
  expect(observePlayer(well, map, healer, player)).toMatchObject({
    injured: false,
    ill: false,
    treated: true,
    causes: { treatment: "care" },
  });
});

it("withholds lasting harm and asks before the affected player's fatal step", async () => {
  const { state, advance } = await setup();
  const consent = { player, agreed: ["harm", "lasting", "fatal"] };
  expect(
    applyPlayerCare(state, map, player, player, "lasting", event("scar"), {
      player,
      agreed: ["harm"],
    }).ok,
  ).toBe(false);
  const scarred = success(
    applyPlayerCare(state, map, player, player, "lasting", event("scar"), consent),
  );
  expect(facts(scarred).injury).toEqual({ lasting: true, cause: "scar" });
  const critical = advance(scarred, 8000n);
  expect(facts(critical).health).toBe(0);
  expect(facts(critical).diedBy).toBeUndefined();
  const fatal = (s: WorldState, warning?: string) =>
    applyPlayerCare(s, map, player, player, "fatal", event("end"), {
      ...consent,
      ...(warning && { warning }),
    });
  const { harm: _harm, ...safe } = map;
  expect(applyPlayerCare(critical, safe, player, player, "fatal", event("end"), consent).ok).toBe(
    false,
  );
  expect(applyPlayerCare(critical, map, healer, player, "fatal", event("end"), consent).ok).toBe(
    false,
  );
  const first = fatal(critical);
  if (first.ok || first.code !== "confirm-fatal") throw new Error("expected warning");
  expect(fatal({ ...critical, revision: critical.revision + 1n }, first.warning).ok).toBe(false);
  const absent = stepOutBody(critical, player, event("away"), { steppedOutBody: "live" });
  expect(fatal(absent, first.warning).ok).toBe(false);
  expect(facts(success(fatal(critical, first.warning))).diedBy).toBe("end");
});
