// Per-PR proof of the Wave 1 long-run qualifier on short horizons: the same documents, cut to hours
// and days, run on Node and workerd through the qualifier, and each invariant check refuses a bundle
// that breaks it. The 30-day and one-year runs themselves belong to the qualification workflow.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  checkResourceQuantityConservation,
  emptyResourceQuantityChanges,
} from "../../packages/kernel/src/world.ts";
import { readPackDirectory } from "../../packages/simulator/cli/pack-source.ts";
import { runInNode } from "../../packages/simulator/cli/runtime.ts";
import { fromBase64, toWireRequest } from "../../packages/simulator/cli/wire.ts";
import { decodeCanonicalBytes } from "../../packages/simulator/src/canonical-decode.ts";
import {
  checkLongRunBundle,
  LIFECYCLE_MAX_LINEAGE,
  SMALL_STEP_RUN,
  summaryHashes,
} from "../../scripts/ci/qualify-wave1-long-run-checks.mjs";
import {
  checkLongRunReference,
  qualifyLongRuns,
} from "../../scripts/ci/qualify-wave1-long-runs.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const HOUR = 3_600_000n;
let directory;
let result;
let bundle;
let bundleBytes;

/** A committed long-run document cut to `hours` after the pack epoch, written to the temp dir. */
async function shortRun(pack, epoch, hours, stepMs) {
  const file = path.join(root, "worlds", pack, "long-runs/long-run-30-days.json");
  const document = JSON.parse(await readFile(file, "utf8"));
  const to = { $bigint: String(epoch + BigInt(hours) * HOUR) };
  document.steps[0] = { ...document.steps[0], to, stepMs: { $bigint: String(stepMs) } };
  document.variants[0].steps[0].to = to;
  const scenarioFile = path.join(directory, `${pack.replaceAll("/", "-")}-${hours}.json`);
  await writeFile(scenarioFile, JSON.stringify(document));
  return {
    packDirectory: path.join(root, "worlds", pack),
    scenarioFile,
    horizonMs: BigInt(hours) * HOUR,
  };
}

beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "clockgrove-wave1-long-runs-test-"));
  const plan = [await shortRun("fixture/reference", 8_640_000_000n, 48, 24n * HOUR)];
  const tiny = { durationMs: 1, peakMemoryBytes: 1 };
  // Wall time on a shared runner is not deterministic: fixture-hall's then 72-hour cut sometimes passed
  // its declared Node budget, 12.8 s then, under load (issue 275). Its Node budget is made generous
  // here and its workerd budget cut to 1 ms and 1 byte, so only the workerd budget decides a verdict.
  const roomy = { durationMs: 600_000, peakMemoryBytes: 8 * 2 ** 30 };
  result = await qualifyLongRuns({
    directory: path.join(directory, "evidence"),
    plan,
    budgets: {
      "clockgrove.fixture-hall long-run-30-days node": roomy,
      "clockgrove.fixture-hall long-run-30-days workers": tiny,
    },
    concurrency: 2,
    log: () => {},
  });
  const residents = result.runs.find((run) => run.pack === "clockgrove.fixture-hall@1.8.0");
  const bytes = await readFile(
    path.join(directory, "evidence", residents.runtimes.node.bundle.path),
  );
  bundleBytes = bytes;
  bundle = decodeCanonicalBytes(new Uint8Array(bytes)).value;
}, 120_000);
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

it("loads in plain Node, as the nightly job starts it", () => {
  const script = path.join(root, "scripts/ci/qualify-wave1-long-runs.mjs");
  const { stderr } = spawnSync(process.execPath, [script, "--no-such-option"], {
    encoding: "utf8",
  });
  expect(stderr).toContain("unknown argument --no-such-option");
});

it("short horizons pass every observable check with identical Node and workerd bundles", async () => {
  expect(result.runs.map((run) => [run.pack, run.horizonMs])).toEqual([
    ["clockgrove.fixture-hall@1.8.0", String(48n * HOUR)],
  ]);
  for (const run of result.runs) {
    expect(run.checks.filter((check) => check.status === "failed")).toEqual([]);
    expect(run.runtimes.node.bundle.digest).toBe(run.runtimes.workers.bundle.digest);
  }
  // The cut document keeps its name, so the budgets are found by it: fixture-hall's Node budget,
  // made generous above, and its workerd budget, cut to 1 ms and 1 byte. Exceeding that one alone
  // fails the run and the result, though every check passed.
  const verdicts = result.runs.map(({ status, runtimes }) => {
    return [status, runtimes.node.budget.status, runtimes.workers.budget.status];
  });
  expect(verdicts).toEqual([["failed", "within", "exceeded"]]);
  // The engine credits each event to its declared actor and records the kernel's conservation verdict.
  const main = bundle.runs[0];
  const credited = main.summary.causes.find(({ actorId }) => actorId === actor(main).objectId);
  expect(credited.events.map(({ type }) => type)).toContain("routine.selected");
  // Movement events carry neither an attribution nor a payload actorId: only the vocabulary's
  // declared actor credits the mover with them, the path the movement fixtures below stand for.
  const performed = (id) =>
    main.summary.causes.find(({ actorId }) => actorId === id)?.events.map(({ type }) => type) ?? [];
  expect(performed("fixture.keeper")).toEqual(
    expect.arrayContaining(["movement.completed", "movement.portal-crossed", "movement.started"]),
  );
  // A transfer's source and an object whose location changes are acted upon, never credited.
  expect(performed("fixture.household-water")).not.toContain("resource.transferred");
  expect(performed("fixture.companion")).not.toContain("location.changed");
  expect(performed("fixture.dependent")).not.toContain("location.changed");
  expect(main.summary.conservation).toEqual({
    check: "resource.quantity-conservation@1",
    violation: null,
  });
  const { node, workers } = result.runs[0].runtimes;
  expect([node.budget.durationMs, workers.budget.durationMs, result.status]).toEqual([
    600_000,
    1,
    "failed",
  ]);
}, 30_000);

it("compares a long-run bundle with its hash reference", async () => {
  expect(result.runs[0].reference).toBe(null);
  const own = await checkLongRunReference(null, bundleBytes);
  expect(own.status).toBe("missing");
  expect((await checkLongRunReference(own.actualBytes, bundleBytes)).status).toBe("match");
  const changed = JSON.parse(new TextDecoder().decode(own.actualBytes));
  changed.runs[0].parts.events = "0".repeat(64);
  const mismatch = await checkLongRunReference(
    new TextEncoder().encode(JSON.stringify(changed)),
    bundleBytes,
  );
  expect([mismatch.status, mismatch.parts]).toEqual(["mismatch", ["runs[main].events"]]);
});

it("fails a long run whose reference differs or is missing and keeps its actual reference", async () => {
  // The committed 30-day reference stands for a stale one: the 48-hour cut's events stop early.
  const stale = path.join(root, "worlds/fixture/reference/long-runs/goldens/long-run-30-days.json");
  const roomy = { durationMs: 600_000, peakMemoryBytes: 8 * 2 ** 30 };
  const evidence = path.join(directory, "references-evidence");
  // The reference comparison reads one runtime's bundle; that Node and workerd write identical
  // bundles is the first test's proof, so these runs start Node alone (a workerd child costs seconds).
  const outcome = await qualifyLongRuns({
    directory: evidence,
    runtimes: ["node"],
    plan: [
      {
        ...(await shortRun("fixture/reference", 8_640_000_000n, 48, 24n * HOUR)),
        referenceFile: stale,
      },
      {
        ...(await shortRun("fixture/reference", 8_640_000_000n, 24, 24n * HOUR)),
        referenceFile: path.join(directory, "absent.json"),
      },
    ],
    budgets: { "clockgrove.fixture-hall long-run-30-days node": roomy },
    concurrency: 2,
    log: () => {},
  });
  const [differs, missing] = outcome.runs;
  expect([differs.status, differs.identical, differs.withinBudgets]).toEqual([
    "failed",
    true,
    true,
  ]);
  expect(differs.checks.filter((check) => check.status === "failed")).toEqual([]);
  expect(differs.reference.status).toBe("mismatch");
  expect(differs.reference.parts).toContain("runs[main].events");
  // The summarised runs' event block hashes locate where the events first differ.
  expect(differs.reference.events).toEqual(
    expect.arrayContaining([expect.stringMatching(/^runs\[main\]\.events\[\d+(\.\.\d+)?\]/)]),
  );
  expect([missing.status, missing.reference.status]).toEqual(["failed", "missing"]);
  expect(outcome.status).toBe("failed");
  for (const run of [differs, missing]) {
    const bundle = await readFile(path.join(evidence, run.runtimes.node.bundle.path));
    const written = await readFile(path.join(evidence, run.reference.actual));
    expect(run.reference.actual).toMatch(/^references\//);
    expect(written).toEqual(Buffer.from((await checkLongRunReference(null, bundle)).actualBytes));
  }
}, 30_000);

const failing = (mutate) => {
  const copy = structuredClone(bundle);
  mutate(copy, copy.runs[0]);
  return checkLongRunBundle(copy, { maxPopulation: 4 })
    .filter((check) => check.status === "failed")
    .map((check) => check.id);
};
const resourceObject = (run) => run.finalState.entities.find((entity) => entity.resource);
const actor = (run) =>
  run.summary.subjects.find((subject) => subject.events.some((e) => e.type === "routine.selected"));
/** The actor dies after its last event, then performs `type` (in `summary.causes`). */
const actAfterDeath = (run, type) => {
  const { objectId, events } = actor(run);
  const end = events.reduce((last, event) => (event.last > last ? event.last : last), 0n);
  events.push({ type: "lifecycle.died", count: 1, first: end, last: end });
  const acted = { type, count: 1, first: end + 1n, last: end + 1n };
  const causes = run.summary.causes.find((entry) => entry.actorId === objectId);
  if (causes) causes.events.push(acted);
  else run.summary.causes.push({ actorId: objectId, events: [acted] });
};
/**
 * A resource holder gains 5 by `resource.boundary-exchanged` with no journaled cause. With `ledger`,
 * the simulator's ledger records the exchange and only the kernel's verdict, computed here by the
 * kernel's own check over the final state without the event, refuses it.
 */
const exchangeWithoutCause = (run, ledger = false) => {
  const initial = structuredClone(run.finalState);
  const holder = resourceObject(run);
  holder.resource.quantity += 5;
  run.eventCounts["resource.boundary-exchanged"] = 1;
  if (!ledger) return;
  const kind = run.summary.resources.find((entry) => entry.kind === holder.resource.kind);
  kind.causes.push({ type: "resource.boundary-exchanged", quantity: 5n });
  const violation = checkResourceQuantityConservation(
    initial,
    run.finalState,
    emptyResourceQuantityChanges(),
  );
  expect(violation).toMatch(/^state\.resources\./u);
  run.summary.conservation.violation = violation;
};

it.each([
  [
    "no-negative-or-conjured-resources",
    (_bundle, run) => (resourceObject(run).resource.quantity = -1),
  ],
  // resource.boundary-exchanged moves quantity into a holder with no journaled cause.
  ["no-negative-or-conjured-resources", (_bundle, run) => exchangeWithoutCause(run)],
  // The simulator's ledger records the exchange, but the kernel's whole-run verdict saw no cause.
  ["no-negative-or-conjured-resources", (_bundle, run) => exchangeWithoutCause(run, true)],
  [
    "no-negative-or-conjured-resources",
    (_bundle, run) => (resourceObject(run).resource.quantity += 1),
  ],
  ["no-negative-or-conjured-resources", (_bundle, run) => delete run.summary.resources],
  [
    "no-orphans-or-containment-cycles",
    (_bundle, run) => (run.finalState.entities[0].locationId = "missing"),
  ],
  [
    "no-duplicate-births-deaths-schedules",
    (_bundle, run) => (run.summary.scheduleDuplicateIds = 1),
  ],
  ["event-volume-bounded", (_bundle, run) => (run.eventCounts["routine.selected"] += 1)],
  ["event-volume-bounded", (_bundle, run) => (run.eventCounts["movement.region-remained"] = 1)],
  ["event-volume-bounded", (_bundle, run) => (run.eventCounts["needs.changed"] *= 50)],
  ["scheduler-queue-bounded", (_bundle, run) => (run.summary.schedulePeak = 1000)],
  ["deterministic-summaries", (_bundle, run) => (run.replay.matches = false)],
  ["decision-references-resolve", (_bundle, run) => (run.summary.undispatchedDecisions = 1)],
  [
    "dead-actors-inactive",
    (_bundle, run) =>
      actor(run).events.push({ type: "lifecycle.died", count: 1, first: 0n, last: 0n }),
  ],
  // Events the actor performs after its death, whoever the engine attributes them to: movement it is
  // the declared actor of, and a pack-declared verb it issued.
  ...["movement.replanned", "movement.completed", "movement.portal-crossed", "pack.verb-used"].map(
    (type) => ["dead-actors-inactive", (_bundle, run) => actAfterDeath(run, type)],
  ),
  ["declared-equivalence", (copy) => (copy.equivalences[0].equivalent = false)],
  ["scenario-assertions", (copy) => (copy.assertions[0].passed = false)],
])("%s refuses a bundle that breaks it", (id, mutate) => {
  expect(failing(() => {})).toEqual([]);
  expect(failing(mutate)).toContain(id);
});

/** Moves the first lifecycle entry out of the counted state into the lineage, dead (#358). */
const moveToLineage = (run, { keepEntity = false } = {}) => {
  const state = run.finalState;
  const entry = state.lifecycle.entries[0];
  const subject = run.summary.subjects.find((item) => item.objectId === entry.objectId);
  const end = subject.events.reduce((last, event) => (event.last > last ? event.last : last), 0n);
  subject.events.push({ type: "lifecycle.died", count: 1, first: end, last: end });
  const entity = state.entities.find((item) => item.objectId === entry.objectId);
  state.lifecycle.entries = state.lifecycle.entries.slice(1);
  // The dead have nothing queued.
  run.schedule.remaining = run.schedule.remaining.filter(
    (item) => item.payload?.objectId !== entry.objectId,
  );
  state.lifecycle.lineage = [
    { ...entry, death: { diedAt: end, cause: "age" }, archetypeId: entity.archetypeId },
  ];
  if (keepEntity) return;
  state.entities = state.entities.filter((item) => item.objectId !== entry.objectId);
  state.wellbeing.entries = state.wellbeing.entries.filter(
    (item) => item.objectId !== entry.objectId,
  );
};

it("reads the dead a birth moved to lifecycle.lineage as lives, not missing objects", () => {
  expect(failing((_bundle, run) => moveToLineage(run))).toEqual([]);
  expect(failing((_bundle, run) => moveToLineage(run, { keepEntity: true }))).toEqual([
    "no-orphans-or-containment-cycles",
  ]);
});

/**
 * Fills the lineage with `size` other dead and drops the dead `moveToLineage` moved there, as a full
 * lineage evicts its earliest dead: only their events remain. A living entry names it as its parent.
 */
const evictFromLineage = (run, size) => {
  const lifecycle = run.finalState.lifecycle;
  const [evicted] = lifecycle.lineage;
  const { bornAt } = evicted;
  lifecycle.lineage = Array.from({ length: size }, (_, index) => {
    const objectId = `lineage-${String(index).padStart(4, "0")}`;
    const death = { diedAt: evicted.death.diedAt + 1n, cause: "age" };
    run.summary.subjects.push({
      objectId,
      events: [
        { type: "lifecycle.born", count: 1, first: bornAt, last: bornAt },
        { type: "lifecycle.died", count: 1, first: death.diedAt, last: death.diedAt },
      ],
    });
    return { ...evicted, objectId, parentIds: [], death };
  });
  lifecycle.entries[0].parentIds = [evicted.objectId];
};

it("accepts the dead a full lineage evicted, known only by their events, and only then", () => {
  const evicted = (size) => (_bundle, run) => {
    moveToLineage(run);
    evictFromLineage(run, size);
  };
  expect(failing(evicted(LIFECYCLE_MAX_LINEAGE))).toEqual([]);
  expect(failing(evicted(LIFECYCLE_MAX_LINEAGE - 1))).toEqual([
    "no-orphans-or-containment-cycles",
    "no-duplicate-births-deaths-schedules",
  ]);
});

it("counts the dead moved to the lineage in the population summary hash", () => {
  const population = (mutate) => {
    const copy = structuredClone(bundle);
    mutate(copy.runs.find((run) => run.name === SMALL_STEP_RUN));
    return summaryHashes(copy).population;
  };
  const moved = population((run) => moveToLineage(run));
  const dropped = population((run) => {
    moveToLineage(run);
    run.finalState.lifecycle.lineage = [];
  });
  expect(population(() => {})).toBe(summaryHashes(bundle).population);
  expect(moved).not.toBe(dropped);
});

it("never passes the perception check it cannot observe, and refuses full recordings", () => {
  const checks = checkLongRunBundle(bundle, { maxPopulation: 4 });
  expect(checks.find((check) => check.id === "no-private-perception-in-public-view").status).toBe(
    "not-observable",
  );
  const full = structuredClone(bundle);
  full.runs[0].recording = "full";
  expect(
    new Set(checkLongRunBundle(full, { maxPopulation: 4 }).map((check) => check.status)),
  ).toEqual(new Set(["failed"]));
});

it("dead-actors-inactive refuses an event the engine attributes to an actor after its death", async () => {
  // An hour into fixture-hall's long run the scenario speaks through the companion, which holds
  // fixture.influence in the committed pack (a `via` command step): the engine credits the transfer
  // to the companion (`summary.causes`). Its death, journaled just before, makes the check refuse
  // exactly that event.
  const files = await readPackDirectory(path.join(root, "worlds/fixture/reference"));
  const document = JSON.parse(
    await readFile(
      path.join(root, "worlds/fixture/reference/long-runs/long-run-30-days.json"),
      "utf8",
    ),
  );
  document.steps = [
    { ...document.steps[0], to: { $bigint: String(8_640_000_000n + HOUR) } },
    {
      key: "companion-transfers",
      kind: "command",
      type: "resource.transfer",
      version: 1,
      payload: {
        fromObjectId: "fixture.household-water",
        toObjectId: "fixture.water-bowl",
        kind: "water",
        quantity: 1,
      },
      via: { actor: "fixture.companion", capability: "fixture.influence@1" },
    },
  ];
  // Only the main run is checked: no aggregate variant, nor the assertions that compare against it.
  document.variants = [];
  document.equivalences = [];
  document.assertions = document.assertions.filter(({ run }) => run === "main");
  const run = await runInNode(
    await toWireRequest({
      manifestBytes: files.manifest,
      resourceBytes: files.resources,
      media: files.media,
      scenarioBytes: new TextEncoder().encode(JSON.stringify(document)),
    }),
  );
  expect(run.response.ok).toBe(true);
  const transferred = decodeCanonicalBytes(fromBase64(run.response.bundle)).value;
  const [main] = transferred.runs;
  const transfer = main.summary.causes
    .find(({ actorId }) => actorId === "fixture.companion")
    ?.events.find(({ type }) => type === "resource.transferred");
  expect(transfer).toBeDefined();
  const deadActors = () =>
    checkLongRunBundle(transferred, { maxPopulation: 6 }).find(
      ({ id }) => id === "dead-actors-inactive",
    );
  expect(deadActors().status).toBe("passed");
  const diedAt = transfer.last - 1n;
  main.summary.subjects
    .find(({ objectId }) => objectId === "fixture.companion")
    .events.push({ type: "lifecycle.died", count: 1, first: diedAt, last: diedAt });
  expect([deadActors().status, deadActors().problems]).toEqual([
    "failed",
    ["main: fixture.companion caused resource.transferred after its death"],
  ]);
}, 30_000);
