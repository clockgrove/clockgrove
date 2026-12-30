// test-tier: 0
// test-seconds: 1
// test-claim: External incidents require current agreement and apply private health changes before personal fatal confirmation.

import type { EventId, ObjectId, SpaceId } from "@clockgrove/contracts";
import { createWorldState, type VisitorIdentity, type WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  applyPlayerCare,
  chooseHarm,
  type HarmIncident,
  initialWorldElements,
  placeBody,
  returnBody,
  settleHarm,
  stepOutBody,
  visitorsOf,
} from "../src/index.js";
import { COMFORT_SPEC, wellbeingWorld } from "./wellbeing.scenario.js";

const player = (id: string) =>
  ({ principalId: id, worldMembershipId: "member-" + id, personaId: "shared" }) as VisitorIdentity;
const a = player("one"),
  b = player("two"),
  room = "zone" as SpaceId;
const cause = "impact" as EventId,
  toolId = "hammer" as ObjectId;
const steps = {
  blow: 1500,
  fall: 500,
  collapse: 8000,
  deepWater: 2000,
  residents: true,
  battles: [{ gameId: "siege", loss: 3000 }],
};
const map = { game: { harm: true }, playerNeeds: { harmSteps: steps } } as const;
const resident = { objectId: "exposed-weather" as ObjectId };
const blow = { kind: "blow", actor: a, target: b, toolId } as const;
const fall = { kind: "fall", spaceId: room, objectId: toolId } as const;
function success<T extends { ok: true; state: WorldState } | { ok: false; code: string }>(
  result: T,
): Extract<T, { ok: true }>;
function success(result: { ok: true; state: WorldState } | { ok: false; code: string }) {
  if (!result.ok) throw new Error(result.code);
  return result;
}
const agree = (
  s: WorldState,
  who: VisitorIdentity,
  choice: Parameters<typeof chooseHarm>[3] = "present",
) => success(chooseHarm(s, map, who, choice, "choice" as EventId)).state;
const incident = (s: WorldState, what: HarmIncident = blow) =>
  settleHarm(s, map, what, cause, COMFORT_SPEC.wellbeing.criticalHealth);
const needs = (s: WorldState, who = b) => visitorsOf(s).body(who)!.needs!;
async function start() {
  const { state } = await wellbeingWorld(COMFORT_SPEC);
  return [a, b].reduce(
    (s, who) => placeBody(s, who, { kind: "joined", spaceId: room }, "join" as EventId, map),
    state,
  );
}

it("requires every membership, binds the terms and clears agreement on withdrawal and departure", async () => {
  const one = agree(await start(), b);
  expect(incident(one)).toMatchObject({
    ok: false,
    reason: "Everyone present must agree before a player can be hurt.",
  });
  expect(incident(one, { ...blow, target: resident })).toMatchObject({
    reason: "Everyone present must agree before anyone can be hurt.",
  });
  const both = agree(one, a);
  expect(
    settleHarm(both, { playerNeeds: { harmSteps: { blow: 2000 } } }, blow, cause, 5000).ok,
  ).toBe(false);
  const hit = success(incident(both, { ...blow, actor: visitorsOf(both).body(a)! }));
  expect(hit.changes).toEqual([
    {
      target: b,
      actor: a,
      objectId: toolId,
      kind: "blow",
      cause,
      spaceId: room,
      from: 10000,
      to: 8500,
    },
  ]);
  expect(needs(hit.state, a).health).toBe(10000);
  expect(needs(hit.state)).toMatchObject({ health: 8500, injury: { cause, lasting: false } });
  const safe = agree(hit.state, b, "withdraw");
  expect(incident(safe)).toMatchObject({ ok: false, code: "no-harm" });
  expect(needs(safe).health).toBe(8500);
  const moved = placeBody(
    both,
    b,
    { kind: "moved", fromSpaceId: room, spaceId: "hall" as SpaceId, exit: "north" },
    cause,
    map,
  );
  expect(visitorsOf(moved).body(b)?.harmAgreement).toEqual(visitorsOf(both).body(b)?.harmAgreement);
  expect(incident(moved).ok).toBe(false);
  const left = placeBody(both, b, { kind: "left", spaceId: room }, cause, map);
  expect(visitorsOf(left).body(b)?.harmAgreement).toBeUndefined();
  const joined = placeBody(left, b, { kind: "joined", spaceId: room }, cause, map);
  expect(incident(joined).ok).toBe(false);
});

it("requires a separate away decision for the whole landing and skips bodies out of play", async () => {
  const both = agree(agree(await start(), a), b);
  for (const steppedOutBody of ["live", "follow"] as const) {
    const away = stepOutBody(both, b, cause, { steppedOutBody }, a);
    expect(incident(away, fall)).toEqual({
      ok: false,
      code: "no-harm",
      reason: "A player in the way has not agreed to harm while away.",
    });
    expect(needs(away, a).health).toBe(10000);
    const back = agree(returnBody(away, b), b, "including-away");
    const gone = stepOutBody(back, b, cause, { steppedOutBody }, a);
    expect(needs(success(incident(gone, fall)).state).health).toBe(9500);
    expect(incident(agree(gone, b, "withdraw"), fall).ok).toBe(false);
  }
  const out = stepOutBody(both, b, cause, { steppedOutBody: "out" });
  expect(needs(success(incident(out, fall)).state).health).toBe(10000);
});

it("charges new exposure and loss only, then requires the victim's fatal warning", async () => {
  const before = agree(agree(await start(), a), b);
  const elements = initialWorldElements(
    { entities: [], facts: [{ subject: room, fact: "water", value: "deep", status: "known" }] },
    0n,
    1000n,
  )!;
  const wet = success(
    incident(createWorldState({ ...before, elements }), { kind: "deepWater", before }),
  ).state;
  expect(needs(wet).health).toBe(8000);
  // A resident is spared too while a player elsewhere has not agreed, and the water still rises.
  const visitors = before.visitors!.map((body) => ({ ...body, spaceId: "hall" as SpaceId }));
  const away = agree(createWorldState({ ...before, visitors }), b, "withdraw");
  const risen = createWorldState({ ...away, elements });
  const rise = { kind: "deepWater", before: away } as const;
  expect(success(incident(risen, rise)).state).toBe(risen);
  expect(success(incident(agree(risen, b), rise)).changes[0]).toMatchObject({ to: 8000 });
  expect(success(incident(wet, { kind: "deepWater", before: wet })).state).toBe(wet);
  const battle = success(
    incident(wet, {
      kind: "battle",
      ending: {
        action: "game-ended",
        game: "siege",
        gameId: "siege-1",
        name: "Siege",
        ending: "won",
        says: "Over",
        spaces: [room],
        players: [
          { ...a, score: 1, result: "win" },
          { ...b, score: 0, result: "loss" },
        ],
      },
    }),
  );
  expect(battle.changes).toEqual([
    { kind: "battle", gameId: "siege-1", target: b, spaceId: room, from: 8000, to: 5000, cause },
  ]);
  const crushed = success(incident(battle.state, { ...fall, kind: "collapse" })).state;
  expect(needs(crushed)).toMatchObject({
    health: 0,
    illness: cause,
    thresholds: { critical: { entered: true, at: 0n }, fatal: { entered: true, at: 0n } },
  });
  expect(needs(crushed).diedBy).toBeUndefined();
  const fatal = (warning?: string) =>
    applyPlayerCare(crushed, map, b, b, "fatal", "death" as EventId, {
      player: b,
      agreed: ["harm", "fatal"],
      ...(warning && { warning }),
    });
  const first = fatal();
  if (first.ok || first.code !== "confirm-fatal") throw new Error("missing warning");
  expect(needs(success(fatal(first.warning)).state).diedBy).toBe("death");
});

it("preserves the real actor for both directions of a blow and leaves undeclared worlds unchanged", async () => {
  const state = agree(agree(await start(), a), b);
  expect(success(incident(state, { ...blow, actor: resident })).changes[0]).toMatchObject({
    actor: resident,
    target: b,
    to: 8500,
  });
  const hit = success(incident(state, { ...blow, target: resident }));
  expect(hit.changes).toEqual([
    {
      kind: "blow",
      actor: a,
      target: resident,
      cause,
      spaceId: room,
      objectId: toolId,
      from: 10000,
      to: 8500,
    },
  ]);
  expect(hit.state.wellbeing?.entries.find((e) => e.objectId === resident.objectId)?.health).toBe(
    8500,
  );
  expect(
    settleHarm(
      state,
      { playerNeeds: { harmSteps: { blow: 500 } } },
      { ...blow, target: resident },
      cause,
      5000,
    ).ok,
  ).toBe(false);
  expect(settleHarm(state, {}, blow, cause, 5000).ok).toBe(false);
  const untouched = success(settleHarm(state, {}, fall, cause, 5000));
  expect(untouched.state).toBe(state);
  expect(untouched.changes).toEqual([]);
});
