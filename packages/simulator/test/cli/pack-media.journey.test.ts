// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 14
// test-claim: A published copy is refused where the pack hides anything else. A pack carries the file each photograph, recording or film names; a missing file or one of the wrong
//  kind is refused when the pack is built, and the message names the thing and the file. The artifact, which a
//  game's page publishes, holds nothing of a file, not even a hash, and the pack passes `pack check` and runs its scenarios.
// Issue 2227. The CLI's own `pack build` on a copy of the shared lighthouse.
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonicalBytes } from "@clockgrove/kernel";
import {
  buildWorldPack,
  decodeResource,
  encodeResource,
  validateWorldPack,
  withholdMedia,
} from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import { encodePackArtifact, readPackArtifact } from "../../cli/artifact.js";
import { readCanonicalFile } from "../../cli/input.js";
import { readPackDirectory, sdkSource } from "../../cli/pack-source.js";
import { packPorts } from "../../cli/ports.js";
import { publishPack } from "../../cli/published-artifact.js";
import { referenceBytes, scenarioReference } from "../../cli/reference.js";
import { runNamedScenario } from "../../cli/scenario.js";
import { decodeCanonicalBytes } from "../../src/canonical-decode.js";
import { checkExternalPack } from "../conformance/external.js";
import { FILM, SOUND, writeAuthoredLighthouse } from "../fixtures/authored-lighthouse.js";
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

it("carries exactly the files its things name, and its artifact tells nothing of what they hold", async () => {
  const media = {
    "beacon.lamp": { ...photograph, file: "moons.jpg" },
    "beacon.larder": { ...recording, file: "tide.m4a" },
    "beacon.cistern": { ...film, file: "gull.mp4" },
  };
  const files = { "moons.jpg": JPEG, "tide.m4a": SOUND, "gull.mp4": FILM };
  const built = await build(media, { ...files, "draft.jpg": JPEG });
  expect(built.envelope.refusal).toBeNull();
  const { media: carried } = sdkSource(await readPackDirectory(built.pack));
  const { builtAs: _, ...source } = sdkSource(readPackArtifact(await readCanonicalFile(built.out)));
  expect(carried).toEqual({
    "gull.mp4": { type: "video/mp4", bytes: new Uint8Array(FILM) },
    "moons.jpg": { type: "image/jpeg", bytes: new Uint8Array(JPEG) },
    "tide.m4a": { type: "audio/mp4", bytes: new Uint8Array(SOUND) },
  });
  // Another photograph in its place gives the same artifact, so nothing in it tells the two apart.
  const other = await build(media, { ...files, "moons.jpg": Buffer.concat([JPEG, latin("x")]) });
  expect((await readFile(built.out)).equals(await readFile(other.out))).toBe(true);
  // The artifact alone still rebuilds the same pack.
  const tested = await invoke(["pack", "test", "--artifact", built.out]);
  expect(tested.envelope).toMatchObject({ status: "ok", refusal: null });
  // Without the files only that very pack builds; anything else needs them.
  const builtAs = (built.envelope.result as { artifact: { contentHash: string } }).artifact
    .contentHash;
  const message = expect.stringMatching(/"beacon\.\w+" names media\/\w+\.\w+, .* not carry/u);
  const error = { code: "MISSING_MEDIA_FILE", message };
  for (const check of [buildWorldPack, validateWorldPack]) {
    expect(await check({ ...source, builtAs }, packPorts)).toMatchObject({ ok: true });
    for (const fresh of [source, { ...source, builtAs: "a".repeat(64) }])
      expect(await check(fresh, packPorts)).toMatchObject({ error });
  }
  // A published copy builds that pack only as it was published: no other file named, nothing reworded.
  const { resources } = withholdMedia(source.resources);
  const visitors = "policies/visitors.json";
  type Thing = { id: string; media?: object };
  const policy = decodeResource(resources[visitors]!, visitors) as { entities: Thing[] };
  const changed = (id: string, change: object) => {
    const entities = policy.entities.map((one) => (one.id === id ? { ...one, ...change } : one));
    const bytes = encodeResource({ ...policy, entities });
    return { ...source, resources: { ...resources, [visitors]: bytes }, builtAs };
  };
  const another = { media: { ...recording, assetId: "asset.other", file: "another.m4a" } };
  const reworded = { code: "HASH_MISMATCH" };
  for (const check of [buildWorldPack, validateWorldPack]) {
    expect(await check(changed("", {}), packPorts)).toMatchObject({ ok: true });
    for (const id of ["beacon.lamp", "beacon.master"]) {
      const named = `"${id}" names media/another.m4a, which the pack does not carry`;
      const missing = { code: "MISSING_MEDIA_FILE", message: named };
      expect(await check(changed(id, another), packPorts)).toMatchObject({ error: missing });
    }
    const other = changed("beacon.lamp", { description: "A lie." });
    expect(await check(other, packPorts)).toMatchObject({ error: reworded });
  }
  // Another JSON spelling of the policy's type is the same policy, and carries the same files.
  const spell = (policy: unknown) =>
    latin(JSON.stringify(policy).replace("clockgrove.visitor", "clockgrove\\u002evisitor"));
  expect((await build(media, files, spell)).envelope.refusal).toBeNull();
});

it("refuses publication when a name or description repeats a carried file's words", async () => {
  for (const [field, media, words, file, bytes] of [
    ["name", photograph, photograph.description, "moons.jpg", JPEG],
    ["description", recording, recording.transcript, "tide.m4a", SOUND],
  ] as const) {
    const built = await build(
      { "beacon.lamp": { ...media, file } },
      { [file]: bytes },
      (policy) => {
        const { entities } = policy as { entities: { id: string }[] };
        Object.assign(entities.find((one) => one.id === "beacon.lamp")!, {
          [field]: `Look: ${words}`,
        });
        return encodeResource(policy);
      },
    );
    expect(built.envelope.refusal).toBeNull();
    const page = built.out + ".page";
    for (const sidecar of ["map.json", "presentation.json"])
      await writeFile(join(built.pack, sidecar), "{}");
    await expect(publishPack(page, { pack: built.pack, artifact: built.out }, [])).rejects.toThrow(
      `"beacon.lamp" repeats private media words at policies/visitors.json.entities[4].${field}. Change the public text before publishing.`,
    );
    await expect(readFile(join(page, "pack/artifact.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  }
});

it("refuses to publish a pack that hides anything, naming every field at once and writing nothing", async () => {
  const lines = { nudge: "Look up.", pointer: "Try the stairs.", answer: "Climb to the lamp." };
  const hiding = {
    fastenings: [
      { id: "gate", kind: "latch", withstands: 90 },
      { id: "hatch", kind: "latch", withstands: 90, word: "heron" },
    ].map((one, i) => ({
      ...one,
      on: { spaceId: "beacon.upper", exit: ["south", "up"][i] },
    })),
    games: [
      {
        ...{ id: "climb", name: "Climb", about: "Reach the lamp.", start: { on: "world" } },
        players: { min: 1, max: 1 },
        endings: [
          {
            ...{ id: "up", name: "Up", how: "Climb.", says: "You did.", result: "win" },
            when: { is: "player-in", space: "beacon.tower" },
          },
        ],
        hints: [lines],
      },
    ],
  };
  const built = await build(
    { "beacon.lamp": recording, "beacon.larder": { ...photograph, file: "moons.jpg" } },
    { "moons.jpg": JPEG },
    (policy) => {
      const { entities } = policy as { entities: { id: string }[] };
      Object.assign(entities[2]!, { discoverBy: "touch" });
      Object.assign(entities[3]!, { manner: { knew: [{ question: "Why?", answer: "Oil." }] } });
      return encodeResource({ ...(policy as object), ...hiding });
    },
  );
  expect(built.envelope.refusal).toBeNull();
  for (const sidecar of ["map.json", "presentation.json"])
    await writeFile(join(built.pack, sidecar), "{}");
  // The lighthouse has no residents with stances: the artifact gets them, and a secret fact, here.
  const decoded = decodeCanonicalBytes(await readFile(built.out));
  if (!decoded.ok) throw new Error("expected an artifact");
  const file = readPackArtifact(decoded.value);
  const subject = { stance: "lie", line: { says: "No oil here.", claims: [] } };
  const claims = [{ id: "oil", says: "The oil is low.", true: true }];
  const behavior = {
    type: "clockgrove.world-behavior-policy",
    policy: {
      stances: { subjects: [{ facts: [{ claims }] }], characters: [{ subjects: [subject] }] },
    },
  };
  const manifest = JSON.parse(Buffer.from(file.manifest).toString());
  manifest.facts = [{ subject: "beacon.lamp", fact: "mass", status: "sealed", secret: true }];
  await writeFile(
    built.out,
    encodePackArtifact(file.artifact, {
      ...file,
      manifest: encodeResource(manifest),
      resources: { ...file.resources, "policies/z.json": encodeResource(behavior) },
    }).bytes,
  );
  const page = `${built.out}.page`;
  await expect(publishPack(page, { pack: built.pack, artifact: built.out }, [])).rejects.toThrow(
    [
      "A published copy would give away what this pack hides:",
      "manifest.json.facts[0].secret",
      "policies/visitors.json.entities[2].discoverBy",
      "policies/visitors.json.entities[3].manner.knew",
      "policies/visitors.json.entities[4].media.transcript",
      "policies/visitors.json.fastenings[1].word",
      "policies/visitors.json.games[0].hints",
      "policies/z.json.policy.stances.characters[0].subjects[0].line",
      "policies/z.json.policy.stances.subjects[0].facts[0].claims[0].true",
      "Host the world instead of publishing it.",
    ].join("\n"),
  );
  await expect(readdir(page)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses a file the pack doesn't carry or one of the wrong kind, naming the thing and the file", async () => {
  const outside = join(scratch.path, "outside.jpg");
  await writeFile(outside, JPEG);
  const lamp = (media: object) => ({ "beacon.lamp": media });
  const as = (media: object) => lamp({ ...media, file: "moons.jpg" });
  const named = { ...photograph, file: "moons.jpg" };
  const other = { "beacon.larder": { ...photograph, file: "other.jpg" } };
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
    [{ ...lamp(named), ...other }, { "moons.jpg": JPEG }, "INVALID_POLICY", "other.jpg"],
  ] as const;
  for (const [media, files, code, says] of refused) {
    const { exitCode, envelope } = await build(JSON.parse(JSON.stringify(media)), files);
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
