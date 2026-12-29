// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.1
// test-claim: A visitor's sound is heard by loudness, distance, what is in the way and the rain, and
//   only one who also sees its maker is counted as having seen them; a visitor next door hears it as a
//   resident beside them does
import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  heardVisitorSound,
  resolveVisitorSoundAudience,
  type VisitorSoundKind,
} from "../src/index.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

const room = (id: string, exits: string[], extra = {}) => ({
  id,
  name: id,
  description: id,
  exits: exits.map((to) => ({ name: to, to })),
  ...extra,
});
const map = {
  spaces: [
    room("zone", ["hall", "vault"]),
    room("hall", ["zone", "yard"]),
    room("yard", ["hall", "field"]),
    room("field", ["yard"]),
    room("vault", ["zone"], { denyEntry: "closed" }),
  ],
};

it("carries a visitor's sound by its loudness and what lies between", async () => {
  const at = (id: string, spaceId: string, distance = 0n) =>
    mover(id, [distance, 0n], { spaceId: spaceId as SpaceId });
  const { partition } = await spatialFixture([
    at("beside", "zone"),
    at("blind", "zone"),
    at("beyond", "zone", 9_000n),
    at("indoors", "hall"),
    at("deaf", "hall"),
    at("outdoors", "yard"),
    at("distant", "field"),
    at("shut", "vault"),
    at("undeclared", "zone"),
  ]);
  const { state } = partition;
  const audience = (
    kind: VisitorSoundKind,
    { range = 5, dark = false, from = "zone", reduce = false } = {},
  ) =>
    heardVisitorSound(kind, {
      state,
      spaceId: from as SpaceId,
      personaId: "singer" as WorldPersonaId,
      dark,
      map: map as never,
      perceivers: {
        policyVersion: 1,
        actors: state.entities
          .map(({ objectId }) => objectId as ObjectId)
          .filter((id) => id !== "undeclared"),
        modality: "sight",
        modalities: {},
        policy: {
          version: 3,
          modalities: [
            { modality: "sight", range: 5 },
            { modality: "sound", range },
          ],
          viewers: [],
          // Subscribing to events brings no sound from out of earshot.
          subscribers: [{ observerId: "distant" }],
          attention: [],
          occlusions: [
            { observerId: "blind", modality: "sight" },
            { observerId: "deaf", modality: "sound" },
          ],
          access: reduce ? [{ observerId: "beside", effect: "reduce" }] : [],
        },
      } as never,
    });
  expect(audience("hum", { reduce: true }).faint).toEqual([
    { actorId: "beside", spaceId: "zone", distance: 0 },
  ]);
  const heard = (...args: Parameters<typeof audience>) => {
    const { witnesses, saw, faint } = audience(...args);
    return [witnesses, saw, faint.map(({ actorId, spaceId }) => `${actorId}@${spaceId}`)];
  };
  const near = [["beside", "blind"], ["beside"]];
  expect(heard("hum")).toEqual([...near, []]);
  expect(heard("sing")).toEqual([...near, ["indoors@hall"]]);
  expect(heard("call")).toEqual([...near, ["indoors@hall", "outdoors@yard"]]);
  // Each way out costs a unit of the hearing range, and in the dark no one sees who it is.
  expect(heard("call", { range: 1 })[2]).toEqual(["indoors@hall"]);
  expect(heard("call", { dark: true })[1]).toEqual([]);
  // From a room with no one in it, those a way off still hear.
  expect(heard("sing", { from: "yard" })[2]).toEqual(["distant@field", "indoors@hall"]);
});

it("lets a visitor next door hear a sound in the rain exactly when a resident there does", async () => {
  const roof = (spaceId: string) =>
    mover(`${spaceId}-roof`, [0n, 0n], {
      spaceId: spaceId as SpaceId,
      shelter: { rainProtection: 10_000 },
    });
  const heardUnder = async (...roofs: string[]) => {
    const resident = mover("resident", [0n, 0n], {
      spaceId: "hall" as SpaceId,
      ...(roofs.includes("hall") && { locationId: "hall-roof" as ObjectId }),
    });
    const { partition } = await spatialFixture([
      mover("beside", [0n, 0n]),
      resident,
      ...roofs.map(roof),
    ]);
    const state = { ...partition.state, weather: { rainIntensity: 10_000 } };
    const policy = {
      version: 3,
      modalities: [{ modality: "sound", range: 1 }],
      weatherRanges: [{ modality: "sound", rainIntensity: 5_000, range: 0 }],
      viewers: [],
      subscribers: [],
      attention: [],
      occlusions: [],
      access: [],
    };
    const reach = new Map([
      ["zone", 0],
      ["hall", 1],
    ]);
    const listener = { observerId: "scene:listener", spaceId: "hall" };
    return resolveVisitorSoundAudience(state, "zone", "singer", reach, policy, listener)
      .filter(({ detailLevel }) => detailLevel === "reduced")
      .map(({ observerId }) => observerId);
  };
  expect(await heardUnder("zone", "hall")).toEqual(["resident", "scene:listener"]);
  // Either end out in the rain is out of earshot, for both.
  expect(await heardUnder("zone")).toEqual([]);
  expect(await heardUnder("hall")).toEqual([]);
});
