// test-tier: 0
// test-seconds: 5
// test-claim: A pack carries the file each photograph, recording or film names; a missing file or one of the wrong
//  kind is refused when the pack is built, and the message names the thing and the file.
// Issue 2227. The CLI's own `pack build` on a copy of the shared lighthouse.
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import { decodeCanonicalBytes } from "../../src/canonical-decode.js";
import { packBuild, REPO_ROOT, temporaryDirectory } from "./helpers.js";

const VISITORS = "policies/visitors.json";
const latin = (text: string) => Buffer.from(text, "latin1");
const JPEG = latin("\xff\xd8\xff\xe0\0\x10JFIF\0\x01\x01\0\0\x01\0\x01\0\0\xff\xd9");
const M4A = latin("\0\0\0\x18ftypM4A \0\0\0\0M4A mp42");
const MP4 = latin("\0\0\0\x18ftypisom\0\0\0\0isommp42");

let scratch: Awaited<ReturnType<typeof temporaryDirectory>>;
beforeAll(async () => {
  scratch = await temporaryDirectory();
});
afterAll(() => scratch.dispose());

let count = 0;
/** Builds the lighthouse with `media` on its things and `files` in its `media/` directory. */
async function build(
  media: Record<string, object>,
  files: Record<string, Buffer>,
  link?: { name: string; to: string },
) {
  const pack = join(scratch.path, `pack-${count++}`);
  await cp(join(REPO_ROOT, "examples/world-packs/shared-lighthouse"), pack, { recursive: true });
  const at = join(pack, "resources", VISITORS);
  const policy = decodeResource(await readFile(at), VISITORS) as { entities: { id: string }[] };
  const entities = policy.entities.map((entity) =>
    media[entity.id] ? { ...entity, media: media[entity.id] } : entity,
  );
  const bytes = encodeResource({ ...policy, entities });
  await writeFile(at, bytes);
  const manifest = JSON.parse(await readFile(join(pack, "manifest.json"), "utf8"));
  const entry = manifest.policies.find((one: { path: string }) => one.path === VISITORS);
  entry.sha256 = createHash("sha256").update(bytes).digest("hex");
  await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
  await mkdir(join(pack, "media"));
  for (const [name, content] of Object.entries(files))
    await writeFile(join(pack, "media", name), content);
  if (link) await symlink(link.to, join(pack, "media", link.name));
  const out = `${pack}.artifact`;
  const { run, envelope } = await packBuild(pack, out);
  return { out, exitCode: run.exitCode, envelope };
}

const photograph = { kind: "photograph", description: "Two moons.", assetId: "asset.moons" };
const recording = { kind: "recording", transcript: "The tide.", assetId: "asset.tide" };
const film = { kind: "film", description: "A gull.", assetId: "asset.gull" };

it("carries exactly the files its things name, and their bytes are part of the pack's identity", async () => {
  const media = {
    "beacon.lamp": { ...photograph, file: "moons.jpg" },
    "beacon.larder": { ...recording, file: "tide.m4a" },
    "beacon.cistern": { ...film, file: "gull.mp4" },
  };
  const files = { "moons.jpg": JPEG, "tide.m4a": M4A, "gull.mp4": MP4 };
  const built = await build(media, { ...files, "draft.jpg": JPEG });
  expect(built.envelope.refusal).toBeNull();
  const decoded = decodeCanonicalBytes(new Uint8Array(await readFile(built.out)));
  if (!decoded.ok) throw new Error("the artifact is not canonical bytes");
  const { source } = decoded.value as { source: { media: object } };
  expect(source.media).toEqual({
    "gull.mp4": { type: "video/mp4", bytes: MP4.toString("base64") },
    "moons.jpg": { type: "image/jpeg", bytes: JPEG.toString("base64") },
    "tide.m4a": { type: "audio/x-m4a", bytes: M4A.toString("base64") },
  });
  const hash = ({ envelope }: typeof built) =>
    (envelope.result as { artifact: { contentHash: string } }).artifact.contentHash;
  const other = await build(media, { ...files, "moons.jpg": Buffer.concat([JPEG, latin("x")]) });
  expect(hash(other)).toMatch(/^[0-9a-f]{64}$/u);
  expect(hash(other)).not.toBe(hash(built));
});

it("refuses a file the pack doesn't carry or one of the wrong kind, naming the thing and the file", async () => {
  const outside = join(scratch.path, "outside.jpg");
  await writeFile(outside, JPEG);
  const lamp = (media: object) => ({ "beacon.lamp": media });
  const named = { ...photograph, file: "moons.jpg" };
  const refused = [
    [lamp(named), {}, "MISSING_MEDIA_FILE", "does not carry"],
    [lamp(named), { "moons.jpg": M4A }, "WRONG_MEDIA_KIND", "JPEG, PNG or WebP"],
    [lamp(named), { "moons.jpg": latin("no picture") }, "WRONG_MEDIA_KIND", "no known type"],
    [lamp({ ...recording, file: "moons.jpg" }), { "moons.jpg": JPEG }, "WRONG_MEDIA_KIND", "M4A"],
    [lamp({ ...film, file: "moons.jpg" }), { "moons.jpg": JPEG }, "WRONG_MEDIA_KIND", "MP4"],
    [
      lamp(named),
      { "moons.jpg": Buffer.concat([JPEG], 3_750_001) },
      "LIMIT_EXCEEDED",
      "at most 3750000",
    ],
    [lamp({ ...named, assetId: undefined }), { "moons.jpg": JPEG }, "INVALID_POLICY", "asset id"],
    // One asset id opens one file.
    [
      { ...lamp(named), "beacon.larder": { ...photograph, file: "other.jpg" } },
      { "moons.jpg": JPEG, "other.jpg": JPEG },
      "INVALID_POLICY",
      "other.jpg",
    ],
  ] as const;
  for (const [media, files, code, says] of refused) {
    const things = Object.fromEntries(
      Object.entries(media).map(([id, value]) => [id, JSON.parse(JSON.stringify(value))]),
    );
    const { exitCode, envelope } = await build(things, files);
    expect(exitCode, code).not.toBe(0);
    expect(envelope.refusal, code).toMatchObject({ code });
    const said = JSON.stringify(envelope.refusal);
    for (const part of ["beacon.lamp", "moons.jpg", says]) expect(said).toContain(part);
  }
  // A path out of the pack, and a link out of it, are no files the pack carries.
  const up = await build(lamp({ ...photograph, file: "../outside.jpg" }), {});
  expect(up.envelope.refusal).toMatchObject({ code: "INVALID_RESOURCE_PATH" });
  const linked = await build(lamp(named), {}, { name: "moons.jpg", to: outside });
  expect(linked.envelope.refusal).toMatchObject({ code: "MISSING_MEDIA_FILE" });
});
