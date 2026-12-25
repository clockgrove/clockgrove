// The lighthouse with files its author gave: a photograph, a recording and a film, all in the hall.
// Not a test file.
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { onTestFinished } from "vitest";
import { fixture, smallPhoto } from "../../media-desk/test/recorded.js";

const LIGHTHOUSE = path.resolve(
  import.meta.dirname,
  "../../../examples/world-packs/shared-lighthouse",
);
const VISITORS = "policies/visitors.json";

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

/** What the author gave, by asset id. The film is an MP4's first box, all the build looks at. */
export async function authorsFiles(): Promise<Record<string, Uint8Array>> {
  return {
    "asset.moons": await smallPhoto(),
    "asset.tide": fixture("voice-memo.m4a"),
    "asset.gull": Buffer.from("\0\0\0\x18ftypisom\0\0\0\0isommp42", "latin1"),
  };
}

/** The pack's directory, carrying `files`; a thing whose asset has no file there names none. */
export async function authoredLighthouse(files: Record<string, Uint8Array>): Promise<string> {
  const pack = await temporary("authored-pack");
  await cp(LIGHTHOUSE, pack, { recursive: true });
  const at = path.join(pack, "resources", VISITORS);
  const policy = decodeResource(await readFile(at), VISITORS) as { entities: { id: string }[] };
  const bytes = encodeResource({
    ...policy,
    entities: policy.entities.map((item) => {
      const media = MEDIA[item.id];
      const file = media && files[media.assetId] && FILES[media.assetId];
      return { ...item, ...(media && { media: { ...media, ...(file && { file }) } }) };
    }),
    game: { points: [], win: { kind: "moved", spaceId: "beacon.tower" }, visitors: { maximum: 2 } },
    allowedMedia: ["picture", "voice", "video"],
    guestMedia: ["picture", "voice", "video"],
  });
  await writeFile(at, bytes);
  const manifest = JSON.parse(await readFile(path.join(pack, "manifest.json"), "utf8"));
  const entry = manifest.policies.find((one: { path: string }) => one.path === VISITORS);
  entry.sha256 = createHash("sha256").update(bytes).digest("hex");
  await writeFile(path.join(pack, "manifest.json"), JSON.stringify(manifest));
  for (const [assetId, content] of Object.entries(files)) {
    const file = path.join(pack, "media", FILES[assetId]!);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return pack;
}
