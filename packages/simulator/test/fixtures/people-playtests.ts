import { decodeOpaqueId } from "@clockgrove/contracts";
import type { GameAction } from "../../src/index.js";

// What the players of two playtests did, in order, by a name for each act. The private game and the
// living world are both played with these, so neither may be given others.

const thing = (id: string) => decodeOpaqueId(id, "ObjectId");
const ADA = "visitor-person-1";
const BO = "visitor-person-2";
const chest = thing("beacon.chest");
const hammer = thing("beacon.hammer");

type Playtest = Readonly<Record<string, readonly [player: string, action: GameAction]>>;

/** Two lift a chest too heavy for one, carry it through two ways, and one lets go. */
export const LIFT_PLAYTEST = {
  alone: ["ada", { kind: "pickup", objectId: chest }],
  ask: ["ada", { kind: "lift", objectId: chest, personId: BO }],
  accept: ["bo", { kind: "accept", personId: ADA, help: "lift", objectId: chest }],
  north: ["ada", { kind: "move", exit: "north" }],
  up: ["bo", { kind: "move", exit: "up" }],
  letGo: ["bo", { kind: "let-go" }],
  down: ["ada", { kind: "move", exit: "down" }],
  letGoAgain: ["bo", { kind: "let-go" }],
} as const satisfies Playtest;

/** One reads and works out what they know, and it is taught on, to a visitor and to the pilot. */
export const KNOW_HOW_PLAYTEST = {
  read: ["ana", { kind: "read", objectId: chest }],
  hammer: ["ana", { kind: "pickup", objectId: hammer }],
  strike: [
    "ana",
    { kind: "use", toolId: hammer, targetId: thing("beacon.desk"), use: "strike" },
  ],
  untaught: ["bo", { kind: "teach", knowHow: "simple-locks", to: ADA }],
  toBo: ["ana", { kind: "teach", knowHow: "simple-locks", to: BO }],
  toBoAgain: ["ana", { kind: "teach", knowHow: "simple-locks", to: BO }],
  toPilotAway: ["ana", { kind: "teach", knowHow: "glass-cutting", to: "beacon.pilot" }],
  anaNorth: ["ana", { kind: "move", exit: "north" }],
  boNorth: ["bo", { kind: "move", exit: "north" }],
  fromPilotEarly: ["bo", { kind: "learn", knowHow: "glass-cutting", from: "beacon.pilot" }],
  toPilot: ["ana", { kind: "teach", knowHow: "glass-cutting", to: "beacon.pilot" }],
  fromPilot: ["bo", { kind: "learn", knowHow: "glass-cutting", from: "beacon.pilot" }],
} as const satisfies Playtest;
