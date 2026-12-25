// test-tier: 0
// test-seconds: 0.1
// test-claim: A visitor's sound is heard by loudness, distance, what is in the way and the rain, and
//   only one who also sees its maker is counted as having seen them

import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { heardVisitorSound, type VisitorSoundKind } from "../src/index.js";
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
  const heard = (kind: VisitorSoundKind, { range = 5, dark = false, from = "zone" } = {}) => {
    const { witnesses, saw, faint } = heardVisitorSound(kind, {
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
          access: [],
        },
      } as never,
    });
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
