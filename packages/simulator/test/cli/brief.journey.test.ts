import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEnvelope, runExecutable, spawnExecutable, temporaryDirectory } from "./helpers.js";

let scratch: Awaited<ReturnType<typeof temporaryDirectory>>;
beforeAll(async () => {
  scratch = await temporaryDirectory();
});
afterAll(() => scratch.dispose());
const minimal = () => ({
  format: "world-brief/1",
  name: "Fixture",
  pitch: "A quiet place",
  view: { dimension: "2d" },
  player: {},
  quest: [],
});
async function check(value: unknown) {
  const file = join(scratch.path, "world-brief.yaml");
  await writeFile(file, JSON.stringify(value));
  const run = await runExecutable(["brief", "check", "--brief", file]);
  return { run, envelope: readEnvelope(run.stdout) };
}
function errors(envelope: { result: unknown }) {
  return (envelope.result as { errors: { code: string; path: string; message: string }[] }).errors;
}

describe("world-brief/1 through the CLI", () => {
  it("accepts only the required answers and returns every documented default", async () => {
    const { run, envelope } = await check(minimal());
    expect(run.exitCode).toBe(0);
    expect(envelope).toMatchObject({
      kind: "clockgrove.cli-result",
      version: 1,
      command: "brief check",
      status: "ok",
      exitCode: 0,
      refusal: null,
    });
    expect(envelope.result).toEqual({
      brief: {
        ...minimal(),
        view: { dimension: "2d", camera: "auto", size: [100, 100] },
        look: { preset: "neutral", mood: "calm", light: "daylight" },
        player: { id: "player", sentence: "", sheet: "" },
        actors: [],
        landmarks: [],
        path: { sentence: "", reaches: [] },
        sound: "",
        bar: "scene",
        target: { engine: "web", platform: "browser", world: "in-page" },
      },
    });
  });

  it("defaults omitted nested fields and resolves generated IDs", async () => {
    const { run, envelope } = await check({
      ...minimal(),
      actors: [{}],
      landmarks: [{}],
      path: { reaches: ["landmark-1"] },
      quest: [{}, { wakes: ["actor-1"], cues: ["landmark-1"] }],
    });
    expect(run.exitCode).toBe(0);
    expect(envelope.result).toMatchObject({
      brief: {
        actors: [
          {
            id: "actor-1",
            sentence: "",
            personality: "",
            voice: { source: "designed", style: "" },
          },
        ],
        landmarks: [{ id: "landmark-1", sentence: "", at: [0, 0], roles: [] }],
        quest: [
          { when: "", wakes: [], cues: [] },
          { when: "", wakes: ["actor-1"], cues: ["landmark-1"] },
        ],
      },
    });
    const collision = await check({ ...minimal(), actors: [{}, { id: "actor-1" }] });
    expect(collision.run.exitCode).toBe(1);
    expect(errors(collision.envelope)).toEqual([
      { code: "BRIEF_DUPLICATE_ID", path: "actors[1].id", message: "duplicate id: actor-1" },
    ]);
  });

  it("checks the committed fixture through the executable", async () => {
    const run = await spawnExecutable([
      "brief",
      "check",
      "--brief",
      "worlds/fixture/world-brief.yaml",
    ]);
    expect(run.exitCode).toBe(0);
    const envelope = readEnvelope(run.stdout);
    expect(envelope.status).toBe("ok");
    expect(envelope.refusal).toBeNull();
    expect((envelope.result as { brief: { format: string } }).brief.format).toBe("world-brief/1");
  });

  it("reports every failing schema field using array-index paths", async () => {
    const { run, envelope } = await check({
      ...minimal(),
      name: 7,
      landmarks: [{ id: "a" }, { id: "b" }, { id: "c", roles: 4 }],
      surprise: true,
    });
    expect(run.exitCode).toBe(1);
    expect(
      errors(envelope)
        .map(({ path }) => path)
        .sort(),
    ).toEqual(["landmarks[2].roles", "name", "surprise"]);
    expect(errors(envelope).every(({ message }) => message.length > 0)).toBe(true);
  });

  it("rejects undeclared path and quest references", async () => {
    const { run, envelope } = await check({
      ...minimal(),
      path: { reaches: ["missing"] },
      quest: [{ wakes: ["absent"], cues: ["unknown"] }],
    });
    expect(run.exitCode).toBe(1);
    expect(errors(envelope)).toEqual([
      {
        code: "BRIEF_UNKNOWN_REFERENCE",
        path: "path.reaches[0]",
        message: "unknown landmark id: missing",
      },
      {
        code: "BRIEF_UNKNOWN_REFERENCE",
        path: "quest[0].wakes[0]",
        message: "unknown actor id: absent",
      },
      {
        code: "BRIEF_UNKNOWN_REFERENCE",
        path: "quest[0].cues[0]",
        message: "unknown landmark id: unknown",
      },
    ]);
  });

  it("rejects duplicate landmark and actor IDs across their shared namespace", async () => {
    const { run, envelope } = await check({
      ...minimal(),
      actors: [{ id: "a" }, { id: "a" }],
      landmarks: [{ id: "b" }, { id: "b" }, { id: "a" }, { id: "player" }],
    });
    expect(run.exitCode).toBe(1);
    expect(errors(envelope).map(({ code, path }) => ({ code, path }))).toEqual(
      ["actors[1].id", "landmarks[1].id", "landmarks[2].id", "landmarks[3].id"].map((path) => ({
        code: "BRIEF_DUPLICATE_ID",
        path,
      })),
    );
  });

  it("rejects Unity in-page including the default world and accepts a peer target", async () => {
    for (const target of [{ engine: "unity", world: "in-page" }, { engine: "unity" }]) {
      const { run, envelope } = await check({ ...minimal(), target });
      expect(run.exitCode).toBe(1);
      expect(errors(envelope)).toContainEqual({
        code: "BRIEF_SCHEMA",
        path: "target.world",
        message: "must NOT be valid",
      });
    }
    const { run, envelope } = await check({
      ...minimal(),
      target: { engine: "godot", platform: "steam", world: "beside-build" },
      view: { dimension: "3d" },
      actors: [{ id: "a" }],
      landmarks: [{ id: "l" }],
      quest: [{ wakes: ["a"], cues: ["l"] }],
      path: { reaches: ["l"] },
    });
    expect(run.exitCode).toBe(0);
    expect(envelope.result).toMatchObject({
      brief: {
        view: { size: [100, 100, 100] },
        actors: [{ sentence: "", personality: "", voice: { source: "designed", style: "" } }],
        landmarks: [{ sentence: "", at: [0, 0, 0], roles: [] }],
        quest: [{ when: "" }],
      },
    });
  });

  it("rejects dimensions that do not match the selected view", async () => {
    const { run, envelope } = await check({
      ...minimal(),
      view: { dimension: "3d", size: [10, 10] },
      landmarks: [{ id: "l", at: [0, 0] }],
    });
    expect(run.exitCode).toBe(1);
    expect(errors(envelope).map(({ path }) => path)).toEqual(
      expect.arrayContaining(["view.size", "landmarks[0].at"]),
    );
  });

  it("uses existing usage and unreadable exit codes for absent options, files and malformed YAML", async () => {
    expect((await runExecutable(["brief", "check"])).exitCode).toBe(2);
    const missing = await runExecutable([
      "brief",
      "check",
      "--brief",
      join(scratch.path, "missing"),
    ]);
    expect(missing.exitCode).toBe(3);
    expect(readEnvelope(missing.stdout).refusal).toEqual({
      code: "INPUT_UNREADABLE",
      path: "--brief",
      message: "the input cannot be read",
    });
    const file = join(scratch.path, "malformed.yaml");
    await writeFile(file, "format: [\n");
    const malformed = await runExecutable(["brief", "check", "--brief", file]);
    expect(malformed.exitCode).toBe(3);
    expect(readEnvelope(malformed.stdout).refusal).toMatchObject({
      code: "NOT_WORLD_BRIEF_YAML",
      path: "--brief",
    });
  });
});
