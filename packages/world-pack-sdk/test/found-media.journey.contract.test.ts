import { expect, it } from "vitest";
import { parseVisitorPolicy } from "../src/index.js";

const cave = { id: "cave.mouth", name: "Mouth", description: "A wet cave mouth.", exits: [] };
const walkman = { id: "cave.walkman", name: "walkman", description: "A scuffed walkman." };
const cassette = {
  id: "cave.cassette",
  name: "cassette",
  article: "a",
  description: "A cassette with a cracked case.",
  media: {
    kind: "recording",
    transcript: "Day nine. The river took the lower passage.",
    assetId: "cave.cassette-tape",
    playerId: "cave.walkman",
    needsLight: true,
  },
};
const photo = {
  id: "cave.photo",
  name: "photograph",
  description: "A curled photograph.",
  media: { kind: "photograph", description: "Two divers grin beside a flooded arch." },
};

function policy(entities: readonly unknown[]) {
  return {
    type: "clockgrove.visitor-policy",
    schemaVersion: 1,
    entrySpaceId: cave.id,
    spaces: [cave],
    entities,
  };
}

function refusal(media: unknown, entities: readonly unknown[] = [walkman]) {
  try {
    parseVisitorPolicy(policy([...entities, { ...photo, media }]));
  } catch (error) {
    const { code, path } = error as { code: string; path: string };
    return { code, path: path.replace(/^visitorPolicy\.entities\[\d+\]\.media/u, "media") };
  }
  return "accepted";
}

it("holds found media as pack text with an optional well formed asset id", () => {
  // cave.cassette-tape is listed in no manifest assets; the engine checks only its form.
  expect(parseVisitorPolicy(policy([walkman, cassette, photo])).entities.slice(1)).toEqual([
    cassette,
    photo,
  ]);
  const recording = { kind: "recording", transcript: "Day nine." };
  for (const [media, code, path] of [
    [{ ...recording, assetId: "not an id" }, "INVALID_IDENTITY", "media.assetId"],
    [{ ...photo.media, transcript: "Day nine." }, "INVALID_POLICY", "media.transcript"],
    [{ kind: "recording" }, "INVALID_POLICY", "media.transcript"],
    [{ kind: "film", description: "x".repeat(4001) }, "INVALID_POLICY", "media.description"],
    [{ kind: "sketch", description: "A map." }, "INVALID_POLICY", "media.kind"],
    [{ ...recording, playerId: "cave.radio" }, "INVALID_POLICY", "media.playerId"],
    [{ ...recording, playerId: photo.id }, "INVALID_POLICY", "media.playerId"],
    [{ ...recording, needsLight: false }, "INVALID_POLICY", "media.needsLight"],
  ] as const)
    expect(refusal(media)).toEqual({ code, path });
  expect(refusal({ kind: "film", description: "x".repeat(4000) })).toBe("accepted");
});
