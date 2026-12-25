// test-tier: 0
// test-seconds: 14
// test-claim: A pack carries the file each photograph, recording or film names; a missing file or one of the wrong
//  kind is refused when the pack is built, and the message names the thing and the file. The artifact, which a
//  game's page publishes, never holds a file, and the pack passes `pack check` and runs its scenarios.
// Issue 2227. The CLI's own `pack build` on a copy of the shared lighthouse.
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonicalBytes } from "@clockgrove/kernel";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import { referenceBytes, scenarioReference } from "../../cli/reference.js";
import { runNamedScenario } from "../../cli/scenario.js";
import { decodeCanonicalBytes } from "../../src/canonical-decode.js";
import { checkExternalPack } from "../conformance/external.js";
import { FILM, SOUND, sha256, writeAuthoredLighthouse } from "../fixtures/authored-lighthouse.js";
import { invoke, packBuild, temporaryDirectory } from "./helpers.js";

const latin = (text: string) => Buffer.from(text, "latin1");
const JPEG = latin("\xff\xd8\xff\xe0\0\x10JFIF\0\x01\x01\0\0\x01\0\x01\0\0\xff\xd9");
/** The same sound with the brand most films have: an ordinary MP4 with sound and no picture. */
const SOUND_ONLY = Buffer.concat([SOUND.subarray(0, 8), latin("isom"), SOUND.subarray(12)]);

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
  encode?: (policy: unknown) => Uint8Array,
  link?: string,
) {
  const pack = join(scratch.path, `packs-${count++}`, "lighthouse");
  await writeAuthoredLighthouse(pack, media, files, { ...(encode && { encode }) });
  if (link) {
    await mkdir(join(pack, "media"));
    await symlink(link, join(pack, "media/moons.jpg"));
  }
  const out = `${pack}.artifact`;
  const { run, envelope } = await packBuild(pack, out);
  return { pack, out, exitCode: run.exitCode, envelope };
}

const photograph = { kind: "photograph", description: "Two moons.", assetId: "asset.moons" };
const recording = { kind: "recording", transcript: "The tide.", assetId: "asset.tide" };
const film = { kind: "film", description: "A gull.", assetId: "asset.gull" };

it("carries exactly the files its things name, by record in its artifact, and their bytes are part of its identity", async () => {
  const media = {
    "beacon.lamp": { ...photograph, file: "moons.jpg" },
    "beacon.larder": { ...recording, file: "tide.m4a" },
    "beacon.cistern": { ...film, file: "gull.mp4" },
  };
  const files = { "moons.jpg": JPEG, "tide.m4a": SOUND, "gull.mp4": FILM };
  const built = await build(media, { ...files, "draft.jpg": JPEG });
  expect(built.envelope.refusal).toBeNull();
  const decoded = decodeCanonicalBytes(new Uint8Array(await readFile(built.out)));
  if (!decoded.ok) throw new Error("the artifact is not canonical bytes");
  const { source } = decoded.value as { source: { media: object } };
  expect(source.media).toEqual({
    "gull.mp4": { type: "video/mp4", sha256: sha256(FILM) },
    "moons.jpg": { type: "image/jpeg", sha256: sha256(JPEG) },
    "tide.m4a": { type: "audio/mp4", sha256: sha256(SOUND) },
  });
  // The artifact alone still rebuilds the same pack.
  const tested = await invoke(["pack", "test", "--artifact", built.out]);
  expect(tested.envelope).toMatchObject({ status: "ok", refusal: null });
  const hash = ({ envelope }: typeof built) =>
    (envelope.result as { artifact: { contentHash: string } }).artifact.contentHash;
  const other = await build(media, { ...files, "moons.jpg": Buffer.concat([JPEG, latin("x")]) });
  expect(hash(other)).toMatch(/^[0-9a-f]{64}$/u);
  expect(hash(other)).not.toBe(hash(built));
  // Another JSON spelling of the policy's type is the same policy, and carries the same files.
  const [plain, spelled] = ["clockgrove.visitor-policy", "clockgrove\\u002evisitor-policy"];
  const escaped = await build(media, files, (policy) =>
    latin(JSON.stringify(policy).replace(plain!, spelled!)),
  );
  expect(escaped.envelope.refusal).toBeNull();
});

it("refuses a file the pack doesn't carry or one of the wrong kind, naming the thing and the file", async () => {
  const outside = join(scratch.path, "outside.jpg");
  await writeFile(outside, JPEG);
  const lamp = (media: object) => ({ "beacon.lamp": media });
  const as = (media: object) => lamp({ ...media, file: "moons.jpg" });
  const named = { ...photograph, file: "moons.jpg" };
  const large = Buffer.concat([JPEG], 3_750_001);
  const refused = [
    [lamp(named), {}, "MISSING_MEDIA_FILE", "does not carry"],
    [lamp(named), { "moons.jpg": SOUND }, "WRONG_MEDIA_KIND", "JPEG, PNG or WebP"],
    [lamp(named), { "moons.jpg": latin("no picture") }, "WRONG_MEDIA_KIND", "no known type"],
    [as(recording), { "moons.jpg": JPEG }, "WRONG_MEDIA_KIND", "M4A"],
    [as(recording), { "moons.jpg": FILM }, "WRONG_MEDIA_KIND", "is video/mp4: a recording"],
    [as(film), { "moons.jpg": JPEG }, "WRONG_MEDIA_KIND", "MP4"],
    [as(film), { "moons.jpg": SOUND_ONLY }, "WRONG_MEDIA_KIND", "is audio/mp4: a film"],
    [lamp(named), { "moons.jpg": large }, "LIMIT_EXCEEDED", "at most 3750000"],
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
  const linked = await build(lamp(named), {}, undefined, outside);
  expect(linked.envelope.refusal).toMatchObject({ code: "MISSING_MEDIA_FILE" });
});

it("passes `pack check` and runs its scenarios, in Node and in workerd, with a file carried", async () => {
  const { pack, envelope } = await build(
    { "beacon.larder": { ...recording, file: "tide.m4a" } },
    { "tide.m4a": SOUND },
  );
  expect(envelope.refusal).toBeNull();
  const { id, version } = JSON.parse(await readFile(join(pack, "manifest.json"), "utf8"));
  for (const directory of ["scenarios", "goldens"]) await mkdir(join(pack, directory));
  const scenario = {
    kind: "clockgrove.scenario",
    schemaVersion: 1,
    name: "quiet-night",
    pack: { id, version },
    steps: [{ kind: "advance", key: "night", to: 160_000n, mode: "live", stepMs: 60_000n }],
    assertions: [{ kind: "eventCount", id: "holds", run: "main", operator: "gte", value: 0 }],
  };
  await writeFile(join(pack, "scenarios/quiet-night.json"), encodeResource(scenario));
  const located = { packRoot: dirname(pack), name: "quiet-night" };
  const run = () => runNamedScenario({ ...located, runtime: "node" });
  const first = await run();
  expect(first.refusal).toBeNull();
  const { bundle } = first.result as { bundle: unknown };
  await writeFile(
    join(pack, "goldens/quiet-night.json"),
    referenceBytes(scenarioReference(canonicalBytes(bundle))),
  );
  expect((await run()).status).toBe("ok");
  const reports = await checkExternalPack(pack);
  expect(reports.map(({ scenario: name }) => name)).toEqual(["quiet-night", "quiet-night"]);
}, 240_000);
