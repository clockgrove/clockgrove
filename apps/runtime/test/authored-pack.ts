// The lighthouse with files its author gave: a photograph, a recording and a film, all in the hall.
// Not a test file.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import {
  FILM,
  writeAuthoredLighthouse,
} from "../../../packages/simulator/test/fixtures/authored-lighthouse.js";
import { fixture, smallPhoto } from "../../media-desk/test/recorded.js";

export const PAINTED = "A ship under two moons.";
export const TAPED = "The tide comes at seven.";
export const FILMED = "A gull takes the keeper's hat.";

const MEDIA: Record<string, { kind: string; assetId: string } & Record<string, string>> = {
  "beacon.lamp": { kind: "photograph", description: PAINTED, assetId: "asset.moons" },
  "beacon.larder": { kind: "recording", transcript: TAPED, assetId: "asset.tide" },
  "beacon.cistern": { kind: "film", description: FILMED, assetId: "asset.gull" },
};
const FILES: Record<string, string> = {
  "asset.moons": "hidden-moons.jpg",
  "asset.tide": "tapes/hidden-tide.m4a",
  "asset.gull": "hidden-gull.mp4",
};

export async function temporary(name: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), `${name}-`));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** What the author gave, by asset id. The film is one red frame. */
export async function authorsFiles(): Promise<Record<string, Uint8Array>> {
  return {
    "asset.moons": await smallPhoto(),
    "asset.tide": fixture("voice-memo.m4a"),
    "asset.gull": FILM,
  };
}

/** The pack's directory, carrying `files`; a thing whose asset has no file there names none. */
export async function authoredLighthouse(files: Record<string, Uint8Array>): Promise<string> {
  const pack = await temporary("authored-pack");
  const media = Object.entries(MEDIA).map(([id, one]) => {
    const file = files[one.assetId] && FILES[one.assetId];
    return [id, { ...one, ...(file && { file }) }] as const;
  });
  const carried = Object.entries(files).map(
    ([assetId, bytes]) => [FILES[assetId]!, bytes] as const,
  );
  await writeAuthoredLighthouse(pack, Object.fromEntries(media), Object.fromEntries(carried), {
    policy: {
      game: {
        points: [],
        win: { kind: "moved", spaceId: "beacon.tower" },
        visitors: { maximum: 2 },
      },
      allowedMedia: ["picture", "voice", "video"],
      guestMedia: ["picture", "voice", "video"],
    },
  });
  return pack;
}
