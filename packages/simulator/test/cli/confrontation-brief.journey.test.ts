import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parse } from "yaml";
import { REPO_ROOT, readEnvelope, runExecutable, temporaryDirectory } from "./helpers.js";
import { search } from "./living-search.js";

let scratch: Awaited<ReturnType<typeof temporaryDirectory>>;
beforeAll(async () => {
  scratch = await temporaryDirectory();
});
afterAll(() => scratch.dispose());
const encounter = () => ({
  id: "actor-1",
  kind: "standoff",
  resident: "actor-1",
  at: "landmark-1",
  trigger: { kind: "interact" },
  tell: "The keeper looks away.",
  outcomes: {
    win: { playerTo: "landmark-1", residentTo: "landmark-2", memory: "I yielded." },
    lose: { playerTo: "landmark-2", residentTo: "landmark-1", memory: "They retreated." },
  },
});
const brief = (confrontations: unknown) => ({
  format: "world-brief/1",
  name: "A standoff",
  pitch: "A visitor meets a keeper.",
  view: { dimension: "2d" },
  player: {},
  actors: [{}],
  landmarks: [{ at: [0, 0] }, { at: [10, 0] }],
  quest: [],
  confrontations,
});
async function check(confrontations: unknown) {
  const file = join(scratch.path, "brief.yaml");
  await writeFile(file, JSON.stringify(brief(confrontations)));
  const run = await runExecutable(["brief", "check", "--brief", file]);
  return { file, run, envelope: readEnvelope(run.stdout) };
}

it("declares confrontation triggers and both world consequences through the real CLI and generator", async () => {
  for (const kind of ["duel", "standoff", "chase"]) {
    const declaration = { ...encounter(), kind };
    const { file, run, envelope } = await check([declaration]);
    expect(run.exitCode).toBe(0);
    expect(
      (envelope.result as { brief: { confrontations: unknown } }).brief.confrontations,
    ).toEqual([declaration]);
    if (kind !== "standoff") continue;
    const out = join(scratch.path, "pack");
    const generated = await runExecutable(["pack", "from-brief", "--brief", file, "--out", out]);
    expect(generated.exitCode).toBe(0);
    const saved = JSON.parse(await readFile(join(out, "brief.json"), "utf8"));
    expect(saved.confrontations).toEqual([declaration]);
  }
  expect((await check([])).run.exitCode).toBe(0);
});

it("refuses invalid confrontation references and malformed declarations with exact field paths", async () => {
  const unknown = "not-declared";
  for (const field of ["resident", "at"]) {
    const { run, envelope } = await check([{ ...encounter(), [field]: unknown }]);
    expect(run.exitCode).toBe(1);
    expect(envelope.refusal).toEqual({
      code: "BRIEF_UNKNOWN_REFERENCE",
      path: `confrontations[0].${field}`,
      message: `unknown ${field === "resident" ? "actor" : "landmark"} id: not-declared`,
    });
  }
  for (const name of ["win", "lose"] as const) {
    for (const field of ["playerTo", "residentTo"]) {
      const entry = encounter();
      const { run, envelope } = await check([
        {
          ...entry,
          outcomes: { ...entry.outcomes, [name]: { ...entry.outcomes[name], [field]: unknown } },
        },
      ]);
      expect(run.exitCode).toBe(1);
      expect(envelope.refusal).toEqual({
        code: "BRIEF_UNKNOWN_REFERENCE",
        path: `confrontations[0].outcomes.${name}.${field}`,
        message: "unknown landmark id: not-declared",
      });
    }
  }
  const duplicate = await check([encounter(), encounter()]);
  expect(duplicate.run.exitCode).toBe(1);
  expect(duplicate.envelope.refusal).toEqual({
    code: "BRIEF_DUPLICATE_ID",
    path: "confrontations[1].id",
    message: "duplicate id: actor-1",
  });
  for (const [entries, path] of [
    [[null], "confrontations[0]"],
    [[{ ...encounter(), id: "" }], "confrontations[0].id"],
    [[{ ...encounter(), kind: "fight" }], "confrontations[0].kind"],
    [[{ ...encounter(), tell: "" }], "confrontations[0].tell"],
    [[{ ...encounter(), id: " \t " }], "confrontations[0].id"],
    [[{ ...encounter(), tell: " \n " }], "confrontations[0].tell"],
    [
      [
        {
          ...encounter(),
          outcomes: {
            ...encounter().outcomes,
            win: { ...encounter().outcomes.win, memory: " \t " },
          },
        },
      ],
      "confrontations[0].outcomes.win.memory",
    ],
    [[{ ...encounter(), trigger: { kind: "enter" } }], "confrontations[0].trigger.kind"],
    [[{ ...encounter(), trigger: {} }], "confrontations[0].trigger.kind"],
    [[{ ...encounter(), outcomes: null }], "confrontations[0].outcomes"],
    [[{ ...encounter(), outcomes: { win: null } }], "confrontations[0].outcomes.lose"],
    [
      [{ ...encounter(), outcomes: { ...encounter().outcomes, win: {} } }],
      "confrontations[0].outcomes.win.playerTo",
    ],
    [[{ ...encounter(), extra: true }], "confrontations[0].extra"],
  ] as const) {
    const { run, envelope } = await check(entries);
    expect(run.exitCode).toBe(1);
    expect(envelope.refusal).toMatchObject({ code: "BRIEF_SCHEMA", path });
  }
});

it("refuses confrontation travel beyond one native decision interval from origin or another outcome", async () => {
  const file = join(scratch.path, "distance.yaml");
  for (const [landmarks, refused] of [
    [[{ at: [0, 0] }, { at: [60000, 0] }], false],
    [[{ at: [0, 0] }, { at: [60001, 0] }], true],
    [[{ at: [-40000, 0] }, { at: [40000, 0] }], true],
  ] as const) {
    await writeFile(file, JSON.stringify({ ...brief([encounter()]), landmarks }));
    const run = await runExecutable(["brief", "check", "--brief", file]);
    expect(run.exitCode).toBe(refused ? 1 : 0);
    if (refused)
      expect(readEnvelope(run.stdout).refusal).toEqual({
        code: "BRIEF_CONFRONTATION_DISTANCE",
        path: "confrontations[0].outcomes.win.residentTo",
        message: `confrontation travel from ${landmarks[0].at[0] === 0 ? "origin" : "landmark-1"} to landmark-2 exceeds 60000 units (one decision interval at 1000 units/second)`,
      });
  }
});

it("makes a world whose quest a visitor wins by examining what it cues and wakes", async () => {
  const source = parse(await readFile(join(REPO_ROOT, "worlds/fixture/world-brief.yaml"), "utf8"));
  // Spelled alike, so each needs a name of its own; and one with nothing said of it.
  source.landmarks.push({ id: "yard.lamp", at: [0, 0] }, { id: "yard.LAMP", at: [0, 0] });
  const brief = join(scratch.path, "won.yaml");
  const out = join(scratch.path, "won");
  await writeFile(brief, JSON.stringify(source));
  expect(
    (await runExecutable(["pack", "from-brief", "--brief", brief, "--out", out])).exitCode,
  ).toBe(0);
  const policy = JSON.parse(await readFile(join(out, "resources/policies/3.json"), "utf8"));
  expect(policy.entities.map((one: { name: string }) => one.name)).toEqual([
    "Master",
    "Lamp",
    "Larder",
    "Cistern",
    "Yard lamp",
    "Yard LAMP 2",
  ]);
  expect(policy.entities[4].description).toBe("Yard lamp is here.");
  const won = await search(out, ["--game", "quest", "--search", "win"]);
  expect(won.refusal).toBeNull();
  const { walkthrough } = won.result as { walkthrough: { act: { target: string } }[] };
  expect(walkthrough.map(({ act }) => act.target)).toEqual([
    "brief.actor-1",
    "brief.landmark-1",
    "brief.landmark-2",
    "brief.landmark-3",
  ]);
  const replayed = await search(out, ["--game", "quest", "--steps", JSON.stringify(walkthrough)]);
  expect(replayed).toMatchObject({ status: "ok", result: { ending: "complete" } });
});
