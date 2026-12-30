// test-tier: 0
// test-seconds: 0.1
// test-claim: A remote power cut changes deck sight, pursuit and sound together while unconditional cave rooms keep their own light.

import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  audibleStandingSounds,
  emptyVisitorSenses,
  livingLook,
  lookAsVisitor,
  pursuitSignals,
  type VisitorMap,
  visitorDark,
} from "../src/index.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

const label = (id: string) => ({ id, name: id, description: id });
const deck = "zone" as SpaceId;
const bay = "engine" as SpaceId;
const personaId = "guest" as WorldPersonaId;

it("a remote power cut hides the deck from guest and guard until a torch shines through", async () => {
  const policy: VisitorMap = {
    entrySpaceId: deck,
    spaces: [
      {
        ...label(deck),
        darkWhen: [
          { thing: "generator", state: "broken" },
          { thing: "switch", state: "opened" },
        ],
        exits: [{ name: "down", to: bay }],
      },
      { ...label(bay), lights: [deck], exits: [{ name: "up", to: deck }] },
    ],
    entities: [
      { ...label("guard"), pursuitMs: 1000 },
      label("generator"),
      label("switch"),
      label("crate"),
      { ...label("torch"), light: { flame: false, heat: false } },
    ],
    standingSounds: [
      {
        id: "alarm",
        spaceId: deck,
        radius: 0,
        silentWhenLit: true,
        description: "Beeps.",
        stopped: "Quiet.",
        returned: "Beeps again.",
      },
    ],
  };
  const {
    partition: { state },
  } = await spatialFixture([
    mover("guard", [0n, 0n], { conversationMode: "cognitive" }),
    mover("crate", [0n, 0n]),
    mover("torch", [0n, 0n], { spaceId: bay }),
    mover("generator", [0n, 0n], { spaceId: bay }),
    mover("switch", [0n, 0n], { spaceId: bay }),
  ]);
  function read(fault?: string, torch = false, coverId?: ObjectId) {
    const now = {
      ...state,
      entities: state.entities.map((item) =>
        item.objectId === fault
          ? {
              ...item,
              useCondition:
                fault === "switch" ? { opened: true as const } : { broken: true as const },
            }
          : item.objectId === "torch" && torch
            ? { ...item, burning: true as const }
            : item,
      ),
    };
    const senses = { ...emptyVisitorSenses, burning: torch ? ["torch" as ObjectId] : [] };
    const observer = { personaId, roles: [], presentPersonas: [personaId], senses };
    const view = lookAsVisitor(policy, deck, now, [], observer);
    if (!view.ok) throw new Error(view.reason);
    const scene = livingLook({
      state: now,
      view,
      sight: { policy, observer, possessions: [], anchor: deck },
    });
    const events = pursuitSignals(now, policy, {
      cause: "step",
      personaId,
      visitorKey: "guest",
      spaceId: deck,
      coverId,
    });
    return [
      scene.lighting.light,
      scene.view.exits.map((exit) => exit.name),
      events.map((event) => event.type),
      audibleStandingSounds(policy, deck, new Set(torch ? [bay] : []), now),
    ];
  }
  expect(read()).toEqual(["ambient", ["down"], ["pursuit.found"], []]);
  for (const fault of ["generator", "switch"]) {
    expect(read(fault)).toEqual(["dark", [], [], ["Beeps."]]);
    expect(read(fault, true)).toEqual(["illuminated", ["down"], ["pursuit.found"], []]);
  }
  expect(read(undefined, false, "crate" as ObjectId)).toEqual(["ambient", ["down"], [], []]);
});

it("unconditional cave darkness and outdoor daylight persist with and without a lantern", async () => {
  const cave: VisitorMap = {
    entrySpaceId: deck,
    spaces: [
      { ...label(deck), dark: true, exits: [] },
      { ...label(bay), exits: [] },
    ],
    entities: [{ ...label("lantern"), light: { flame: true, heat: true } }],
  };
  const {
    partition: { state },
  } = await spatialFixture([mover("lantern", [0n, 0n])]);
  for (const room of [deck, bay]) {
    expect(visitorDark(cave, room, state, emptyVisitorSenses)).toBe(room === deck);
    expect(
      visitorDark(cave, room, state, { ...emptyVisitorSenses, burning: ["lantern" as ObjectId] }),
    ).toBe(false);
  }
});
