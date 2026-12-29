// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: Carrying and game placement end cover and leave clothing wearable only with the garment.
import type { EventId, ObjectId, SpaceId } from "@clockgrove/contracts";
import {
  afterSharedCarry,
  createWorldState,
  personaHolder,
  type VisitorIdentity,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { placeBody, recordCover, visitorsOf } from "../src/visitor/bodies.js";
import { placePlayer } from "../src/visitor/game-starts.js";
import { dressPlayer } from "../src/visitor/player-needs.js";
import { screenedByCover } from "../src/world/pursuit.js";
import { COMFORT_SPEC, wellbeingWorld } from "./wellbeing.scenario.js";

const player = {
  principalId: "ada",
  worldMembershipId: "ada-member",
  personaId: "player",
} as VisitorIdentity;
const friend = {
  principalId: "bo",
  worldMembershipId: "bo-member",
  personaId: "friend",
} as VisitorIdentity;
const twin = { ...friend, personaId: player.personaId };
const hall = "hall" as SpaceId,
  yard = "yard" as SpaceId;
const coat = "coat" as ObjectId,
  screen = "screen" as ObjectId,
  chest = "chest" as ObjectId;
const map = { playerNeeds: { clothing: [coat] } };
const by = personaHolder(player.personaId);
const body = (state: WorldState, who = player) => visitorsOf(state).body(who)!;

async function hiddenWith(other: VisitorIdentity) {
  const { state } = await wellbeingWorld(COMFORT_SPEC);
  const { pose, archetypeId } = state.entities[0]!;
  const props = [coat, screen, chest].map((objectId) => ({
    objectId,
    spaceId: hall,
    pose,
    archetypeId,
    ...(objectId === coat && { heldBy: by }),
  }));
  let next = createWorldState({
    ...state,
    entities: [...state.entities, ...props].sort((a, b) => (a.objectId < b.objectId ? -1 : 1)),
  });
  for (const who of [player, other]) {
    next = placeBody(
      next,
      who,
      { kind: "joined", spaceId: hall },
      `join-${who.principalId}` as EventId,
      map,
    );
    next = recordCover(next, who, screen);
    expect(screenedByCover(next, hall, body(next, who).coverId)).toBe(true);
  }
  return next;
}

async function dressedWith(other: VisitorIdentity, wearer = player) {
  const dressed = dressPlayer(await hiddenWith(other), map, wearer, coat, true);
  if (!dressed.ok) throw new Error(dressed.code);
  expect(body(dressed.state, wearer).needs?.worn).toEqual([coat]);
  return dressed.state;
}

it("brings both bearers back into view after a shared carry", async () => {
  const state = await dressedWith(friend);
  const bearers = [by, personaHolder(friend.personaId)];
  const lifted = createWorldState({
    ...state,
    lifts: [{ objectId: chest, people: 2, bearers, asked: [], up: true }],
  });
  const load = { by, bearers, objectId: chest, along: [coat], pose: state.entities[0]!.pose };
  const away = afterSharedCarry(lifted, { ...load, fromSpaceId: hall, spaceId: yard, exit: "out" });
  const back = afterSharedCarry(away, { ...load, fromSpaceId: yard, spaceId: hall, exit: "in" });
  expect(body(away).needs?.worn).toEqual([coat]);
  expect(body(back).needs?.worn).toEqual([coat]);
  for (const who of [player, friend]) {
    expect(body(away, who).spaceId).toBe(yard);
    expect(body(back, who).spaceId).toBe(hall);
    expect(screenedByCover(back, hall, body(back, who).coverId)).toBe(false);
    expect(body(away, who).coverId).toBeUndefined();
  }
});

function start(state: WorldState, spaceId: SpaceId) {
  return placePlayer(state, player, {
    spaceId,
    frameId: state.spatialFrames[0]!.frameId,
    items: [],
  })!;
}

it("ends cover only for the body moved by a game start", async () => {
  const here = start(await dressedWith(twin), hall);
  expect(body(here).coverId).toBe(screen);
  const away = start(here, yard);
  expect(body(away).spaceId).toBe(yard);
  expect(body(away).needs?.worn).toEqual([coat]);
  expect(body(away, twin).coverId).toBe(screen);
  expect(body(away).coverId).toBeUndefined();
});

it("lets the arriving body wear the coat its twin wore before the game start", async () => {
  const away = start(await dressedWith(twin, twin), yard);
  expect(body(away, twin).needs?.worn).toEqual([]);
  expect(dressPlayer(away, map, twin, coat, true).ok).toBe(false);
  const worn = dressPlayer(away, map, player, coat, true);
  if (!worn.ok) throw new Error(worn.code);
  expect(body(worn.state).needs?.worn).toEqual([coat]);
});
