// The original long-run registrations, split only at public parent boundaries.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import freeze from "../../tests/ci/wave8-entry.json" with { type: "json" };
import { deployableWorldPackDirectories } from "./world-packs.mjs";

const native = "native-parity.long-run.test.ts";
const autonomous = "autonomous-parity.long-run.test.ts";
const journal = "journal-parity.long-run.test.ts";
const year = "journal-parity-one-year.long-run.test.ts";
const clientBranch = "scenario-client-branch.long-run.test.ts";
const wave8Products = "wave8-products.long-run.test.ts";
const placeCrossings = "place-crossings.long-run.test.ts";
const clientBranchScenarios = freeze.scenarios.filter(({ scenario }) => scenario);
const clientBranchOther = [
  ["fixture", "neutral-conformance"],
  ["playground", "weathered-rock"],
  ["mirror-room", "mirror-room-surviving-testimony"],
  ["mirror-room", "mirror-room-traces"],
];
const packs = [
  "fixture",
  "fixture/personality",
  "fixture/reference",
  "fixture/routines",
  "mirror-room",
  "playground",
  "routine-household",
  "tallowmere",
  "wickerfold",
];
// Wickerfold's growers work through every simulated day, so its runs have runners of their own (PR 2218).
const others = packs.filter((name) => name !== "fixture/reference" && name !== "wickerfold");
export const parents = {
  "native-reference-golden": [[native, "runs every fixture/reference scenario natively"]],
  "native-reference-rule": [[native, "runs the fixture/reference rule scenarios natively"]],
  "autonomous-reference": [
    [autonomous, "owns bounded fixture/reference native process and disposable PostgreSQL"],
  ],
  "other-native": [
    ...others.flatMap((pack) => [
      [native, `runs every ${pack} scenario natively`],
      ...(pack === "routine-household" || pack === "tallowmere"
        ? []
        : [[native, `runs the ${pack} rule scenarios natively`]]),
      [autonomous, `owns bounded ${pack} native process and disposable PostgreSQL`],
    ]),
    [native, "runs differential perception natively under the pack policy"],
    [native, "runs differential perception natively under the scenario policy"],
    [native, "runs the food public commands natively"],
    [native, "runs the stale snack decisions natively"],
  ],
  wickerfold: [
    [native, "runs every wickerfold scenario natively"],
    [autonomous, "owns bounded wickerfold native process and disposable PostgreSQL"],
  ],
  "wickerfold-soak": [
    [native, "runs the wickerfold soak's main plan natively"],
    [native, "runs the wickerfold soak's aggregate plan natively"],
  ],
  journal: [
    [journal, "matches the golden for every committed scenario and variant"],
    [journal, "matches the pure run for fixture long-run-30-days"],
    [journal, "matches the pure run for fixture/reference long-run-30-days"],
    [year, "matches the pure run for fixture/reference long-run-one-year"],
  ],
  "scenario-client-branch": [
    ...clientBranchScenarios.map(({ id }) => [
      clientBranch,
      `native ${id}: SDK convergence and independent replayable branch`,
    ]),
    ...clientBranchOther.map(([pack, id]) => [
      clientBranch,
      `native ${pack}/${id}: SDK convergence and independent replayable branch`,
    ]),
  ],
  // Local Wave 8 product checks: no native parity transcript, only their two Vitest parents.
  "wave8-products": [
    [wave8Products, "checks Worker and Journal goldens together without certifying a local run"],
    [
      wave8Products,
      "resumes the preview and records all four Wave 8 probes without awarding local staging credit",
    ],
  ],
  "place-crossings": [
    [placeCrossings, "loses and doubles nobody in 10,000 crossings with owners killed at random"],
  ],
  portable: [],
};
export const lanes = Object.keys(parents).sort();
export const runtimeConfig = "apps/runtime/vitest.long-run.config.ts";
const checkout = fileURLToPath(new URL("../..", import.meta.url));
/** The `check` of every workspace project that has one, so a new project is expected without a list to keep. */
const projectChecks = ["packages/*", "apps/*", "templates/*"]
  .flatMap((projects) => globSync(`${projects}/package.json`, { cwd: checkout }))
  .map((file) => JSON.parse(readFileSync(path.join(checkout, file), "utf8")))
  .filter((project) => project.scripts?.check !== undefined)
  .map((project) => `${project.name}#check`);
export const portableTasks = [
  ...projectChecks,
  "@clockgrove/kernel#test:long-run",
  "@clockgrove/simulator#test:long-run",
].sort();

export function laneCommand(id, output) {
  assert(lanes.includes(id), "unknown long-run lane");
  if (id === "portable")
    return [
      "pnpm",
      "exec",
      "turbo",
      "run",
      "check",
      "@clockgrove/kernel#test:long-run",
      "@clockgrove/simulator#test:long-run",
      "--force",
      "--summarize",
    ];
  const rows = parents[id];
  const files = [...new Set(rows.map(([file]) => `apps/runtime/test/${file}`))].sort();
  const pattern = `(?:${rows.map(([, title]) => title.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")})$`;
  return [
    "pnpm",
    "exec",
    "vitest",
    "run",
    "--config",
    runtimeConfig,
    ...files,
    ...(id === "journal" ? [] : ["-t", pattern]),
    "--reporter=default",
    "--reporter=json",
    `--outputFile.json=${path.join(output, "parents.json")}`,
  ];
}

export const inventoryCommand = (output) => [
  "pnpm",
  "exec",
  "vitest",
  "list",
  "--config",
  runtimeConfig,
  "--staticParse=false",
  `--json=${path.join(output, "registrations.json")}`,
];
export const graphCommand = [
  "pnpm",
  "exec",
  "turbo",
  "run",
  "check",
  "test:long-run",
  "--dry=json",
];
const modes = [
  "headless",
  "frequent-alarms",
  "long-sleep",
  "workflow-catch-up",
  "redelivery",
  "restart",
  "replacement",
];
// The registered autonomous parent intentionally omits these reference scenarios.
const omitted = new Set([
  "months-fast-forward",
  "walk-crossings",
  "cedar-growth",
  "birth-and-parentage",
  "boundary-walk",
  "fence-gap-portal",
  "street-dwell",
  "surface-marks",
  "porch-testimony",
  "elder-teaches-young",
]);
const controls = new Set([
  "fixture/neutral-conformance",
  "fixture/reference/food-decay-and-conservation",
  "fixture/reference/differential-perception",
  "fixture/reference/stale-snack-dish",
  "fixture/reference/learned-snack-dish",
  "fixture/reference/familiar-neighbour",
  "fixture/reference/cedar-growth",
  "playground/weathered-rock",
]);
const signed = new Set([
  "learned-snack-dish",
  "familiar-neighbour",
  "cedar-growth",
  "elder-teaches-young",
]);
const extraNative = new Set([
  "differential-perception",
  "food-decay-and-conservation",
  "stale-snack-dish",
]);
export const journalChecks = [
  "steps",
  "state-hash",
  "continuation",
  "projection",
  "random-state",
  "schedules",
  "event-stream",
  "replay",
  "snapshot-replay",
  "checkpoints",
  "bundle",
].sort();
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));

export async function coveragePlan(root) {
  const plan = Object.fromEntries(
    lanes.map((id) => [id, { native: {}, governed: [], autonomous: [], journal: {} }]),
  );
  const publicFood = await readJson(
    path.join(root, "scripts/ci/food-public-command-reference.json"),
  );
  for (const pack of await deployableWorldPackDirectories(root)) {
    const directory = path.join(root, "worlds", pack, "goldens");
    const files = await readdir(directory).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const goldens = files.filter((f) => f.endsWith(".json") && !f.endsWith(".actual.json"));
    if (!goldens.length) continue;
    const ref = pack === "fixture/reference";
    const village = pack === "wickerfold";
    const goldenLane = ref ? "native-reference-golden" : village ? "wickerfold" : "other-native";
    const soakLane = village ? "wickerfold-soak" : goldenLane;
    for (const file of goldens) {
      const scenario = file.slice(0, -5);
      const base = `${pack}/${scenario}`;
      for (const run of (await readJson(path.join(directory, file))).runs) {
        const key = `${base}:${run.name}`;
        const mainLane =
          ref && signed.has(scenario)
            ? "native-reference-rule"
            : ref && extraNative.has(scenario)
              ? "other-native"
              : goldenLane;
        const label = key === publicFood.run ? "public-command parity" : "parity";
        const usesSignedGolden =
          signed.has(scenario) ||
          extraNative.has(scenario) ||
          [
            "rule-chain",
            "neutral-conformance",
            "personality-places",
            "family-rain",
            "weathered-rock",
            "mirror-room-surviving-testimony",
            "mirror-room-traces",
          ].includes(scenario);
        plan[mainLane].native[`${label} ${key}`] =
          key === publicFood.run
            ? publicFood.finalStateHash
            : usesSignedGolden
              ? run.finalStateHash
              : null;
        if (controls.has(base)) plan[goldenLane].native[`rules-off control ${key}`] = null;
        if (!ref || !omitted.has(scenario)) {
          plan[ref ? "autonomous-reference" : goldenLane].autonomous.push(
            ...modes.map((mode) => `${key}:${mode}`),
          );
        }
        plan.journal.journal[`scenarios:${key}`] = run.finalStateHash;
      }
    }
    const soak = await readJson(
      path.join(root, "worlds", pack, "long-runs", "long-run-30-days.json"),
    );
    for (const run of ["main", ...(soak.variants ?? []).map(({ name }) => name)]) {
      const key = `${pack}/long-run-30-days:${run}`;
      plan[soakLane].native[`parity ${key}`] = null;
      if (pack === "fixture" || ref) plan.journal.journal[`long-runs:${key}`] = null;
    }
  }
  const year = await readJson(
    path.join(root, "worlds/fixture/reference/long-runs/long-run-one-year.json"),
  );
  for (const run of ["main", ...(year.variants ?? []).map(({ name }) => name)])
    plan.journal.journal[`long-runs:fixture/reference/long-run-one-year:${run}`] = null;
  for (const { id, scenario } of clientBranchScenarios) {
    const document = await readJson(path.join(root, scenario));
    for (const run of ["main", ...(document.variants ?? []).map(({ name }) => name)])
      plan["scenario-client-branch"].native[`parity fixture/reference/${id}:${run}`] = null;
  }
  for (const [pack, id] of clientBranchOther) {
    const document = await readJson(path.join(root, "worlds", pack, "scenarios", `${id}.json`));
    for (const run of ["main", ...(document.variants ?? []).map(({ name }) => name)])
      plan["scenario-client-branch"].native[`parity ${pack}/${id}:${run}`] = null;
  }
  // Relationship receipts accompany every native variant. Signed native execution also reports
  // rule firings; the original comparison only emits learned evidence for the packs below.
  for (const [id, lane] of Object.entries(plan)) {
    for (const row of Object.keys(lane.native)) {
      const key = row.split(" ").at(-1);
      const scenario = key.slice(0, key.indexOf(":"));
      const name = scenario.split("/").at(-1);
      lane.governed.push(`relationship ${key}`);
      if (
        (scenario.startsWith("fixture/reference/") &&
          !["street-dwell", "surface-marks"].includes(name)) ||
        (scenario.startsWith("mirror-room/") && name !== "long-run-30-days")
      )
        lane.governed.push(`learned ${key}`);
      const signedScenario =
        signed.has(name) ||
        extraNative.has(name) ||
        [
          "rule-chain",
          "neutral-conformance",
          "personality-places",
          "family-rain",
          "weathered-rock",
          "mirror-room-surviving-testimony",
          "mirror-room-traces",
        ].includes(name);
      if (
        id !== "scenario-client-branch" &&
        !row.startsWith("rules-off control ") &&
        signedScenario
      )
        lane.governed.push(`rule ${key}`);
    }
  }
  return plan;
}
