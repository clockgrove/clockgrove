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
async function checkYaml(value: string) {
  const file = join(scratch.path, "world-brief.yaml");
  await writeFile(file, value);
  const run = await runExecutable(["brief", "check", "--brief", file]);
  return { run, envelope: readEnvelope(run.stdout) };
}
async function check(value: unknown) {
  return checkYaml(JSON.stringify(value));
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

  it("accepts side-on and rejects an unknown view through the executable", async () => {
    const valid = await check({ ...minimal(), view: { dimension: "2d", camera: "side-on" } });
    expect(valid.run.exitCode).toBe(0);
    expect(valid.envelope.result).toMatchObject({ brief: { view: { camera: "side-on" } } });
    const invalid = await check({ ...minimal(), view: { dimension: "2d", camera: "unknown" } });
    expect(invalid.run.exitCode).toBe(1);
    expect(errors(invalid.envelope)).toEqual([
      {
        code: "BRIEF_SCHEMA",
        path: "view.camera",
        message: "must be equal to one of the allowed values",
      },
    ]);
  });

  it("checks side-on landmarks and path endpoints in authored ground coordinates", async () => {
    const brief = {
      ...minimal(),
      view: { dimension: "2d", camera: "side-on", size: [400, 100] },
      landmarks: [{ id: "lamp", at: [300, 0] }],
      path: { reaches: ["lamp"] },
    };
    expect((await check(brief)).run.exitCode).toBe(0);
    const offGround = await check({ ...brief, landmarks: [{ id: "lamp", at: [300, 1] }] });
    expect(offGround.run.exitCode).toBe(1);
    expect(errors(offGround.envelope)).toEqual([
      {
        code: "BRIEF_OFF_GROUND",
        path: "landmarks[0].at",
        message: "landmark lamp must stand on the side-on ground line y=0",
      },
    ]);
    const outside = await check({ ...brief, landmarks: [{ id: "lamp", at: [400, 0] }] });
    expect(outside.run.exitCode).toBe(1);
    expect(errors(outside.envelope)[0]).toEqual({
      code: "BRIEF_OUT_OF_BOUNDS",
      path: "landmarks[0].at",
      message: "landmark lamp and its one-unit collider must fit within the side-on width",
    });
    const threeD = await check({
      ...brief,
      view: { dimension: "3d", camera: "side-on" },
      landmarks: [],
      path: {},
    });
    expect(threeD.run.exitCode).toBe(1);
    expect(errors(threeD.envelope)[0]).toEqual({
      code: "BRIEF_VIEW_DIMENSION",
      path: "view.dimension",
      message: "side-on requires a 2d view",
    });
  });

  it("advertises exactly the supported views and confrontations through capabilities --json", async () => {
    const run = await spawnExecutable(["capabilities", "--json"]);
    expect(run.exitCode).toBe(0);
    expect(readEnvelope(run.stdout).result).toEqual({
      views: ["auto", "overhead", "angled", "isometric", "side-on"],
      confrontations: {
        kinds: ["duel", "standoff", "chase"],
        mode: "turn-based",
        trigger: "interact",
        actions: ["wait", "act"],
        outcomes: ["win", "lose"],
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

  it("reports exact schema diagnostic reasons alongside array-index paths", async () => {
    const { run, envelope } = await check({
      ...minimal(),
      name: 7,
      landmarks: [{ id: "a" }, { id: "b" }, { id: "c", roles: 4 }],
      surprise: true,
    });
    expect(run.exitCode).toBe(1);
    expect(errors(envelope)).toEqual([
      { code: "BRIEF_SCHEMA", path: "surprise", message: "must NOT have additional properties" },
      { code: "BRIEF_SCHEMA", path: "name", message: "must be string" },
      { code: "BRIEF_SCHEMA", path: "landmarks[2].roles", message: "must be array" },
    ]);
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
      ["actors[1].id", "landmarks[1].id", "landmarks[2].id"].map((path) => ({
        code: "BRIEF_DUPLICATE_ID",
        path,
      })),
    );
  });

  it("rejects Unity in-page including the default world and accepts a peer target", async () => {
    for (const target of [{ engine: "unity", world: "in-page" }, { engine: "unity" }]) {
      const { run, envelope } = await check({ ...minimal(), target });
      expect(run.exitCode).toBe(1);
      expect(errors(envelope)).toEqual([
        {
          code: "BRIEF_SCHEMA",
          path: "target.world",
          message: "in-page hosting is incompatible with the unity engine",
        },
      ]);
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

  it("rejects unsupported envelope numbers with field diagnostics", async () => {
    for (const [value, message] of [
      ["0.5", "must be integer"],
      ["9007199254740992", "must be <= 9007199254740991"],
      ["-9007199254740992", "must be >= -9007199254740991"],
      [".nan", "must be integer"],
      [".inf", "must be integer"],
    ] as const) {
      const source = JSON.stringify({ ...minimal(), landmarks: [{ at: ["NUMBER", 0] }] });
      const { run, envelope } = await checkYaml(source.replace('"NUMBER"', value));
      expect(run.exitCode).toBe(1);
      expect(errors(envelope)).toContainEqual({
        code: "BRIEF_SCHEMA",
        path: "landmarks[0].at[0]",
        message,
      });
    }
    const size = await check({ ...minimal(), view: { dimension: "2d", size: [10.5, 10] } });
    expect(size.run.exitCode).toBe(1);
    expect(errors(size.envelope)).toContainEqual({
      code: "BRIEF_SCHEMA",
      path: "view.size[0]",
      message: "must be integer",
    });
    const source = JSON.stringify({
      ...minimal(),
      landmarks: [{ at: ["NUMBER", 9007199254740991] }],
    });
    const accepted = await checkYaml(source.replace('"NUMBER"', "-0"));
    expect(accepted.run.exitCode).toBe(0);
    expect(accepted.envelope.result).toMatchObject({
      brief: { landmarks: [{ at: [0, 9007199254740991] }] },
    });
  });

  it("rejects fractional YAML scalars before numeric rounding", async () => {
    const source = JSON.stringify({ ...minimal(), landmarks: [{ at: ["NUMBER", 0] }] });
    for (const scalar of ["9007199254740990.5", "9.0071992547409905e15", "1e-400"]) {
      const { run, envelope } = await checkYaml(source.replace('"NUMBER"', scalar));
      expect(run.exitCode).toBe(1);
      expect(errors(envelope)).toEqual([
        { code: "BRIEF_SCHEMA", path: "landmarks[0].at[0]", message: "must be integer" },
      ]);
    }
    const accepted = await checkYaml(source.replace('"NUMBER"', "9007199254740991.0e0"));
    expect(accepted.run.exitCode).toBe(0);
    expect(accepted.envelope.result).toMatchObject({
      brief: { landmarks: [{ at: [9007199254740991, 0] }] },
    });
  });

  it("rejects YAML object types whose entries cannot survive JSON conversion", async () => {
    const source =
      "format: world-brief/1\nname: Fixture\npitch: A quiet place\nview: {dimension: 2d}\nplayer: {}\n";
    for (const fields of [
      "quest: []\ntarget: !!omap [engine: unity, world: in-page]",
      "quest: [!!omap [wakes: [missing]]]",
      "quest: []\nactors: [!!omap [id: duplicate], !!omap [id: duplicate]]",
      "quest: []\nlook: !!set {preset: null}",
    ]) {
      const { run, envelope } = await checkYaml(source + fields);
      expect(run.exitCode).toBe(3);
      expect(envelope.refusal).toEqual({
        code: "NOT_WORLD_BRIEF_YAML",
        path: "--brief",
        message: "unsupported YAML object type cannot represent a world brief",
      });
    }
  });

  it("collects independent schema, identity, reference, target and geometry errors together", async () => {
    const { run, envelope } = await check({
      ...minimal(),
      view: { dimension: "2d", camera: "side-on" },
      landmarks: [{ at: [60001, 1] }, { at: [60002, 0] }],
      confrontations: [
        {
          id: "duel",
          kind: "duel",
          resident: "same",
          at: "landmark-1",
          trigger: { kind: "interact" },
          tell: "Draw!",
          outcomes: {
            win: { playerTo: "landmark-2", residentTo: "landmark-1", memory: "Won" },
            lose: { playerTo: "landmark-1", residentTo: "landmark-2", memory: "Lost" },
          },
        },
      ],
      name: 7,
      actors: [{ id: "same" }, { id: "same" }],
      quest: [{ wakes: ["absent"] }],
      target: { engine: "unity" },
    });
    expect(run.exitCode).toBe(1);
    expect(errors(envelope)).toEqual([
      { code: "BRIEF_SCHEMA", path: "name", message: "must be string" },
      {
        code: "BRIEF_SCHEMA",
        path: "target.world",
        message: "in-page hosting is incompatible with the unity engine",
      },
      { code: "BRIEF_DUPLICATE_ID", path: "actors[1].id", message: "duplicate id: same" },
      {
        code: "BRIEF_UNKNOWN_REFERENCE",
        path: "quest[0].wakes[0]",
        message: "unknown actor id: absent",
      },
      {
        code: "BRIEF_CONFRONTATION_DISTANCE",
        path: "confrontations[0].at",
        message:
          "confrontation travel from origin to landmark-1 exceeds 60000 units (one decision interval at 1000 units/second)",
      },
      {
        code: "BRIEF_CONFRONTATION_DISTANCE",
        path: "confrontations[0].outcomes.win.playerTo",
        message:
          "confrontation travel from origin to landmark-2 exceeds 60000 units (one decision interval at 1000 units/second)",
      },
      {
        code: "BRIEF_OFF_GROUND",
        path: "landmarks[0].at",
        message: "landmark landmark-1 must stand on the side-on ground line y=0",
      },
      {
        code: "BRIEF_OUT_OF_BOUNDS",
        path: "landmarks[0].at",
        message: "landmark landmark-1 and its one-unit collider must fit within the side-on width",
      },
      {
        code: "BRIEF_OUT_OF_BOUNDS",
        path: "landmarks[1].at",
        message: "landmark landmark-2 and its one-unit collider must fit within the side-on width",
      },
    ]);
  });

  it("isolates YAML aliases before applying defaults", async () => {
    const source =
      "format: world-brief/1\nname: Fixture\npitch: A quiet place\nview: {dimension: 2d}\nplayer: &empty {}\nlook: *empty\nquest: []\n";
    const { run, envelope } = await checkYaml(source);
    expect(run.exitCode).toBe(0);
    expect(envelope.result).toMatchObject({
      brief: {
        player: { id: "player", sentence: "", sheet: "" },
        look: { preset: "neutral", mood: "calm", light: "daylight" },
      },
    });
    const cyclic = await checkYaml("&cycle {player: *cycle}");
    expect(cyclic.run.exitCode).toBe(3);
    expect(cyclic.envelope.refusal).toEqual({
      code: "NOT_WORLD_BRIEF_YAML",
      path: "--brief",
      message: "cyclic YAML aliases cannot represent a world brief",
    });
  });

  it("keeps player IDs outside the actor and landmark duplicate namespace", async () => {
    for (const identity of [{ actors: [{ id: "player" }] }, { landmarks: [{ id: "player" }] }]) {
      const { run, envelope } = await check({ ...minimal(), ...identity });
      expect(run.exitCode).toBe(0);
      expect(envelope.status).toBe("ok");
    }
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
    const wrong = await runExecutable(["brief", "check", "--file", "brief.yaml"]);
    expect(wrong.exitCode).toBe(2);
    expect(readEnvelope(wrong.stdout).refusal).toEqual({
      code: "UNKNOWN_OPTION",
      path: "--file",
      message: "unknown option. Usage: clockgrove brief check --brief <value>",
    });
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
