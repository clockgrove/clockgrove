import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { type WorldPerceptionPolicy, witnessedSpeech } from "../src/index.js";
import { visitorSpeechSource } from "../src/world-perception.js";

const spaceId = "room" as SpaceId;
const state = createWorldState({
  schemaVersion: 1,
  tenantId: "tenant",
  worldId: "world",
  timelineId: "live",
  partitionId: "partition",
  revision: 7n,
  simulationTime: 100n,
  weather: { rainIntensity: 0 },
  spatialFrames: [
    {
      frameId: "floor",
      version: 1,
      dimensions: 2,
      unit: { name: "millimetre", fractionalDigits: 0 },
      axes: {
        axes: [
          { name: "x", positiveDirection: "east" },
          { name: "y", positiveDirection: "north" },
        ],
      },
      origin: [0n, 0n],
      gravity: { kind: "constant-vector", vector: [0n, -9800n] },
    },
  ],
  entities: ["keeper", "pilot"].map((objectId, index) => ({
    objectId,
    spaceId,
    archetypeId: "fixture.object@1",
    conversationMode: "cognitive",
    pose: { frameId: "floor", frameVersion: 1, coordinates: [BigInt(index), 0n] },
    physics: { mass: 500, material: "oak", shape: "box", movable: true, breakable: false },
  })),
} as never);
const policy = (overrides: object = {}) =>
  ({
    policyVersion: "senses@1",
    actors: ["keeper", "pilot"],
    modality: "sight",
    modalities: {},
    policy: {
      version: 3,
      modalities: [
        { modality: "sight", range: 1000 },
        { modality: "sound", range: 1000 },
      ],
      viewers: [],
      subscribers: [],
      attention: [],
      occlusions: [],
      access: [],
      ...overrides,
    },
  }) as unknown as WorldPerceptionPolicy;
const whisper = (installed: WorldPerceptionPolicy) => {
  const witnessed = witnessedSpeech(
    { kind: "whisper", text: "Only you know the code.", recipientActorId: "pilot" } as never,
    spaceId,
    state,
    "ada" as WorldPersonaId,
    installed,
  );
  return {
    unheard: witnessed.recipientUnheard ?? false,
    witnesses: witnessed.witnesses,
    observers: visitorSpeechSource(witnessed, "event", "command").observers,
  };
};

it("a whisper's recipient hears it only when the installed policy lets it hear in full", () => {
  expect(whisper(policy())).toEqual({
    unheard: false,
    witnesses: ["keeper"],
    observers: [
      { observerId: "pilot", modality: "sound", reasonCode: "direct-target" },
      { observerId: "keeper", modality: "sight", reasonCode: "space-contents" },
    ],
  });
  // Deafened, the recipient is recorded unheard and as an onlooker: it sees the whisper, no words.
  // Reduced or denied, it perceives the whisper not at all.
  const onlookers = {
    unheard: true,
    witnesses: ["keeper", "pilot"],
    observers: ["keeper", "pilot"].map((observerId) => ({
      observerId,
      modality: "sight",
      reasonCode: "space-contents",
    })),
  };
  expect(whisper(policy({ occlusions: [{ observerId: "pilot", modality: "sound" }] }))).toEqual(
    onlookers,
  );
  expect(whisper(policy({ access: [{ observerId: "pilot", effect: "reduce" }] }))).toEqual({
    unheard: true,
    witnesses: ["keeper"],
    observers: [{ observerId: "keeper", modality: "sight", reasonCode: "space-contents" }],
  });
  expect(whisper(policy({ access: [{ observerId: "pilot", effect: "deny" }] }))).toEqual({
    unheard: true,
    witnesses: ["keeper"],
    observers: [{ observerId: "keeper", modality: "sight", reasonCode: "space-contents" }],
  });
});
