import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { WorldPackBuild } from "@clockgrove/world-pack-sdk";
import { afterAll, describe, expect, it } from "vitest";
import { ACTUAL_SUFFIX } from "../../cli/pack-source.js";
import { parseReference } from "../../cli/reference.js";
import { toWireRequest } from "../../cli/wire.js";
import {
  checkArtifactImmutability,
  checkContractCoverage,
  checkReproducibleBuild,
  checkScenarioGoldenLayout,
  checkSeedGenesis,
  checkValidateAndBuild,
  type PackValidation,
  validatePack,
} from "./checks.js";
import { checkEngineNeutrality } from "./neutrality.js";
import {
  CONFORMANCE_WORLDS_ROOT,
  discoverPackDirectories,
  type LoadedPack,
  loadAllPacks,
  loadPack,
  REPO_ROOT,
  SMALL_PACKS,
} from "./pack-source.js";
import {
  ResourceLedger,
  runInNode,
  runInWorkers,
  startWorkers,
  type WorkersSession,
} from "./runtime.js";
import { checkScenarios, type EarlyRun } from "./scenarios.js";

/**
 * The shared pack conformance suite. Every directory under `worlds/` that holds a `manifest.json`
 * is a committed pack and gets the same checks; with no committed pack only the engine-neutrality
 * check has anything to look at.
 */
const directories = discoverPackDirectories();
const RUNTIME_TIMEOUT = 240000;
/**
 * Per PR the small packs run every scenario; the other packs run this fixed set, which covers every
 * scenario step kind (command, advance live and fast-forward, retry, ask; restart is in the fixture pack's
 * rule-chain). Nightly, conformance.long-run.test.ts replays every scenario in Node and a fixed set
 * in workerd.
 */
const PR_SCENARIOS: Readonly<Record<string, readonly string[]>> = {
  reference: ["food-decay-and-conservation", "memory-answers", "porch-testimony"],
  playground: ["weathered-rock"],
  "mirror-room": ["mirror-room-surviving-testimony", "mirror-room-traces"],
  tallowmere: ["tallowmere-hub"],
  wickerfold: ["wickerfold-day"],
};

// One workerd serves every small pack's scenarios in turn: each replay is its own request. It starts,
// and is sent every small pack's scenarios one after another, when the file loads, so its compile,
// boot and replays overlap the Node work of the earlier tests; each pack's test checks those runs.
const workersLedger = new ResourceLedger();
afterAll(() => workersLedger.disposeAll());
const smallDirectories = directories.filter((directory) =>
  SMALL_PACKS.includes(basename(directory)),
);
const workersSession: Promise<WorkersSession> | undefined =
  smallDirectories[0] === undefined
    ? undefined
    : startWorkers(basename(smallDirectories[0]), workersLedger);
const ignore = () => undefined;
let workersStarting = workersSession !== undefined;
workersSession?.then(
  () => {
    workersStarting = false;
  },
  () => {
    workersStarting = false;
  },
);
const workersRuns = new Map<string, Promise<ReadonlyMap<string, EarlyRun>>>();
{
  let previousPack: Promise<unknown> = Promise.resolve();
  let previousRun: Promise<unknown> = Promise.resolve();
  for (const directory of smallDirectories) {
    const runs = previousPack.then(async () => {
      const pack = await loadPack(directory);
      const byName = new Map<string, EarlyRun>();
      // Longest recorded output first, as checkScenarios orders a pack's replays.
      const size = (name: string): number => {
        const golden = pack.goldens.find((file) => file.name === name);
        return golden === undefined ? 0 : (parseReference(golden.bytes)?.size ?? 0);
      };
      const ordered = [...pack.scenarios].sort((a, b) => size(b.name) - size(a.name));
      for (const scenario of ordered) {
        const request = await toWireRequest({
          manifestBytes: pack.manifestBytes,
          resourceBytes: pack.resourceBytes,
          media: pack.source.media,
          scenarioBytes: scenario.bytes,
        });
        const run = previousRun
          .then(() => workersSession!)
          .then((session) => runInWorkers(pack.name, session, request));
        previousRun = run.catch(ignore);
        byName.set(scenario.name, { request, run });
      }
      return byName;
    });
    previousPack = runs.catch(ignore);
    workersRuns.set(directory, runs);
  }
}

// While a small pack's test waits on workerd's compile and boot this process would idle, so it
// starts the Node runs of the other packs' per-PR scenarios; their tests check them. Once workerd
// runs, this process must send it the requests, so no further run is started.
const nodeRuns = new Map<string, Map<string, EarlyRun>>();
let startingNodeRuns = false;
async function startNodeRunsWhile(waiting: () => boolean): Promise<void> {
  if (startingNodeRuns) return;
  startingNodeRuns = true;
  try {
    for (const directory of directories) {
      const selected = PR_SCENARIOS[basename(directory)];
      if (selected === undefined || SMALL_PACKS.includes(basename(directory))) continue;
      if (!waiting()) return;
      const pack = await loadPack(directory);
      const byName = nodeRuns.get(directory) ?? new Map<string, EarlyRun>();
      nodeRuns.set(directory, byName);
      for (const scenario of pack.scenarios) {
        if (!selected.includes(scenario.name) || byName.has(scenario.name)) continue;
        if (!waiting()) return;
        const request = await toWireRequest({
          manifestBytes: pack.manifestBytes,
          resourceBytes: pack.resourceBytes,
          media: pack.source.media,
          scenarioBytes: scenario.bytes,
        });
        const run = runInNode(request);
        byName.set(scenario.name, { request, run });
        await run.catch(ignore);
      }
    }
  } finally {
    startingNodeRuns = false;
  }
}

// Each pack's bytes are validated, and validated and built, once; the checks that only read the
// result share it.
const validations = new Map<string, PackValidation>();
const validationOf = (directory: string, pack: LoadedPack): PackValidation => {
  let validation = validations.get(directory);
  if (validation === undefined) {
    validation = validatePack(pack);
    validations.set(directory, validation);
  }
  return validation;
};
const builds = new Map<string, Promise<WorldPackBuild>>();

describe("pack conformance", () => {
  it("discovers every committed pack under worlds/ (none is a pass)", async () => {
    expect(directories).toEqual([...directories].sort());
    expect((await loadAllPacks()).map((pack) => pack.name)).toEqual(
      directories.map((directory) => basename(directory)),
    );
  });

  it("keeps engine sources free of pack identities and reference-world names", async () => {
    await checkEngineNeutrality(await loadAllPacks());
  });

  it("commits only reference files, under 1 MiB together", () => {
    const files = readdirSync(CONFORMANCE_WORLDS_ROOT, { recursive: true, encoding: "utf8" })
      .filter(
        (path) =>
          basename(dirname(path)) === "goldens" &&
          path.endsWith(".json") &&
          !path.endsWith(ACTUAL_SUFFIX),
      )
      .map((path) => ({ path, bytes: readFileSync(join(CONFORMANCE_WORLDS_ROOT, path)) }));
    for (const { path, bytes } of files)
      expect(parseReference(bytes), `${path} is not a reference file`).not.toBeNull();
    const total = files.reduce((sum, file) => sum + file.bytes.length, 0);
    const largest = files.reduce(
      (top, file) => (file.bytes.length > top.bytes.length ? file : top),
      { path: "none", bytes: new Uint8Array() },
    );
    expect(
      total,
      `references total ${total} bytes; largest ${largest.path} (${largest.bytes.length} bytes)`,
    ).toBeLessThan(1_048_576);
  });

  it("preserves the personality-free neutral-conformance golden", async () => {
    const pack = await loadPack(
      join(REPO_ROOT, "packages/simulator/test/fixtures/neutral/fixture"),
    );
    const scenarios = pack.scenarios.filter(({ name }) => name === "neutral-conformance");
    expect(scenarios).toHaveLength(1);
    await checkScenarios({ ...pack, scenarios }, new ResourceLedger(), {
      workers: false,
      ruleIntents: false,
    });
  });

  for (const directory of directories) {
    describe(`pack ${basename(directory)}`, () => {
      it("validates and builds with the simulator ports", async () => {
        const pack = await loadPack(directory);
        const build = checkValidateAndBuild(pack, validationOf(directory, pack));
        builds.set(directory, build);
        await build;
      });

      it("builds reproducibly from the same and a reordered source", async () => {
        await checkReproducibleBuild(await loadPack(directory));
      });

      it("returns an immutable artifact and leaves the source unchanged", async () => {
        await checkArtifactImmutability(await loadPack(directory));
      });

      it("seeds genesis with the recorded seed projection and verifies the bundle", async () => {
        const pack = await loadPack(directory);
        const build =
          (await builds.get(directory)?.catch(ignore)) ??
          (await checkValidateAndBuild(pack, validationOf(directory, pack)));
        await checkSeedGenesis(pack, build);
      });

      it("covers the engine contracts", async () => {
        const pack = await loadPack(directory);
        await checkContractCoverage(pack, validationOf(directory, pack));
      });

      it("pairs every scenario with exactly one golden", async () => {
        checkScenarioGoldenLayout(await loadPack(directory));
      });

      const name = basename(directory);
      const workers = SMALL_PACKS.includes(name);
      const selected = workers ? undefined : (PR_SCENARIOS[name] ?? []);
      it(
        workers
          ? "runs every scenario identically in Node and workerd and matches its golden"
          : "runs its per-PR scenarios in Node and matches their goldens",
        async () => {
          const pack = await loadPack(directory);
          const scenarios =
            selected === undefined
              ? pack.scenarios
              : pack.scenarios.filter((scenario) => selected.includes(scenario.name));
          if (selected !== undefined)
            expect(scenarios.map((scenario) => scenario.name)).toEqual(selected);
          // Not awaited here: the Node runs need not wait for workerd to boot.
          const session = workers ? workersSession : undefined;
          const runs = await workersRuns.get(directory)?.catch(ignore);
          if (runs !== undefined) void startNodeRunsWhile(() => workersStarting).catch(ignore);
          const early = nodeRuns.get(directory);
          await checkScenarios({ ...pack, scenarios }, new ResourceLedger(), {
            workers,
            ...(session === undefined ? {} : { session }),
            ...(runs === undefined ? {} : { workersRuns: runs }),
            ...(early === undefined ? {} : { nodeRuns: early }),
            validation: validationOf(directory, pack),
          });
        },
        RUNTIME_TIMEOUT,
      );
    });
  }
});
