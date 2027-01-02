import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readPackDirectory } from "../../../packages/simulator/cli/pack-source.js";
import { parseReference } from "../../../packages/simulator/cli/reference.js";
import { journalEvidence, qualificationTenants } from "./wave8-products.js";
import type { LocalWorldReady } from "./world.js";
import { FIXTURE_PACK } from "./world-pack.js";

type Owner = Pick<LocalWorldReady, "origin" | "scope"> & { token: string };
// Cloud journey request deadline, also the local world's session bound.
const timeout = 120_000;
// A staging replay may use the fixture staging Worker's 5-minute CPU limit; months-fast-forward took
// 185 s of wall time there for 87 s of CPU.
const stagingTimeout = 300_000;
const root = path.resolve(import.meta.dirname, "../../..");
const decoder = new TextDecoder("utf-8", { fatal: true });

async function plans() {
  const { scenarios } = JSON.parse(
    await readFile(path.join(root, "tests/ci/wave8-entry.json"), "utf8"),
  ) as {
    scenarios: { id: string; scenario?: string; golden?: string; packs?: string[] }[];
  };
  const ids = scenarios.map(({ id }) => id);
  assert.equal(new Set(ids).size, 10);
  assert.equal(ids.length, 10);
  const neutral = scenarios.at(-1);
  assert(typeof neutral?.id === "string" && neutral.id.trim().length > 0);
  const packs = neutral?.packs;
  const names = ["neutral-conformance", "mirror-room-traces", "weathered-rock"];
  assert(Array.isArray(packs) && packs.length === names.length);
  assert.equal(new Set(packs).size, names.length);
  const conformance = packs.map((pack, index) => {
    assert.match(pack, /^worlds\/[a-z0-9]+(?:-[a-z0-9]+)*$/u);
    const scenario = names[index];
    assert(scenario);
    return { pack, scenario };
  });
  const primary = scenarios.slice(0, -1).map(({ id, scenario, golden }) => {
    const pack = "worlds/fixture/reference";
    assert.equal(scenario, `${pack}/scenarios/${id}.json`);
    assert.equal(golden, `${pack}/goldens/${id}.json`);
    return { pack, scenario: id };
  });
  return {
    ids,
    runs: [...primary, ...conformance],
  };
}

async function load(pack: string, scenario: string) {
  const files = await readPackDirectory(path.join(root, pack));
  const document = files.scenarios.find((file) => file.name === scenario);
  const golden = files.goldens.find((file) => file.name === scenario);
  assert(document && golden);
  const reference = parseReference(golden.bytes);
  assert(reference);
  const text = decoder.decode(document.bytes);
  const input = JSON.stringify({
    manifest: decoder.decode(files.manifest),
    resources: Object.fromEntries(
      Object.keys(files.resources)
        .sort()
        .map((key) => [key, decoder.decode(files.resources[key])]),
    ),
    scenario: text,
  });
  return {
    input,
    reference,
    expected: {
      scenario,
      assertions: (JSON.parse(text) as { assertions: unknown[] }).assertions.length,
      sha256: reference.sha256,
    },
  };
}

/** Each scenario the Worker replays, with the complete input a run sends it. */
export async function scenarioInputs() {
  const { runs } = await plans();
  return Promise.all(
    runs.map(async ({ pack, scenario }) => ({
      name: `${pack.slice("worlds/".length)}/${scenario}`,
      input: (await load(pack, scenario)).input,
    })),
  );
}

async function replays(
  candidate: string,
  owners: readonly (() => Promise<Owner>)[],
  staging: boolean,
  products: boolean,
) {
  const { ids, runs } = await plans();
  const loaded = await Promise.all(runs.map(({ pack, scenario }) => load(pack, scenario)));
  // Each owner's Worker replays one scenario at a time, so its owners share the queue, longest
  // first: a replay's time follows the size of the output it reproduces (the golden's `size`).
  const queue = loaded
    .map((run, index) => ({ index, size: run.reference.size }))
    .sort((left, right) => right.size - left.size || left.index - right.index)
    .map(({ index }) => index);
  const results: ({ pack: string } & (typeof loaded)[number]["expected"])[] = [];
  const journal: unknown[] = [];
  let version: string | undefined;
  let failed = false;
  async function replay(index: number, owner: () => Promise<Owner>) {
    const { pack, scenario } = runs[index] as (typeof runs)[number];
    const { input, expected, reference } = loaded[index] as (typeof loaded)[number];
    const product = products && scenario !== "neutral-conformance";
    // Mint a fresh short-lived owner token for each request on staging.
    const { origin, scope, token } = await owner();
    if (staging) assert.equal(origin, "https://staging.clockgrove.dev");
    const response = await fetch(new URL("/v1/runtime/qualification/wave8/scenarios", origin), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(staging ? stagingTimeout : timeout),
      headers: {
        authorization: `Bearer ${token}`,
        "x-qualification-candidate": candidate,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...scope, input, journal: product }),
    });
    assert.equal(response.status, 200, `Qualification failed for ${scenario}`);
    const { plans: actual, ...result } = (await response.json()) as Record<string, unknown>;
    if (product) journal[index] = { pack, ...expected, plans: journalEvidence(reference, actual) };
    else assert.equal(actual, undefined);
    assert(typeof result.version === "string");
    if (staging) assert(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(result.version));
    else assert.equal(result.version, "hosted only");
    version ??= result.version;
    assert.deepEqual(result, { candidate, version, ...expected });
    results[index] = { pack, ...expected };
  }
  await Promise.all(
    owners.map(async (owner) => {
      try {
        for (let index = queue.shift(); index !== undefined && !failed; index = queue.shift())
          await replay(index, owner);
      } catch (error) {
        failed = true;
        throw error;
      }
    }),
  );
  assert.equal(results.filter(Boolean).length, runs.length);
  // The entry counts only neutral-conformance toward the tenth scenario's assertions.
  const primary = results.slice(0, ids.length);
  const assertions = primary.reduce((total, result) => total + result.assertions, 0);
  assert.equal(assertions, 195);
  if (products) assert.equal(journal.filter(Boolean).length, 11);
  return {
    version,
    ids,
    assertions,
    primary,
    additional: results.slice(ids.length),
    ...(products ? { journal: journal.filter(Boolean) } : {}),
  };
}

export function hostedScenarioReplays(
  candidate: string,
  owner: () => Promise<Owner>,
  products = false,
) {
  return replays(candidate, [owner], true, products);
}

export async function localScenarioReplays(candidate: string, products = false) {
  const { bundleLocalWorker, runLocalWorld } = await import("./world.js");
  const options = products
    ? // Product runs need the reference tenant free and the Journal long-run session bound.
      {
        pack: path.dirname(FIXTURE_PACK),
        qualificationTenants: await qualificationTenants(),
        sessionMs: 15 * 60_000,
      }
    : { pack: FIXTURE_PACK, sessionMs: timeout };
  // A world's Worker runs one CPU-bound replay at a time. Plain replays split the queue between two
  // worlds, the two CPUs of one runtime Vitest lane (`availableParallelism() / 2` lanes): the
  // longest replay, months-fast-forward, is over 40% of the work, so a third world would barely
  // shorten the run. Product runs, a tier 2 long run, keep one world.
  const directory = await mkdtemp(path.join(tmpdir(), "clockgrove-wave8-"));
  const workerScript = bundleLocalWorker(directory);
  workerScript.catch(() => undefined);
  const stop = Promise.withResolvers<void>();
  const worlds = Array.from({ length: products ? 1 : 2 }, () => {
    const ready = Promise.withResolvers<LocalWorldReady>();
    const running = runLocalWorld(
      { ...options, workerScript, port: 0, requestsPerMinute: 10_000, onRuntimeLog: () => {} },
      ready.resolve,
      stop.promise,
    );
    const world = Promise.race([ready.promise, running]).then((world) => {
      assert(world);
      return world;
    });
    world.catch(() => undefined);
    return { running, world };
  });
  try {
    return await replays(
      candidate,
      worlds.map(({ world }) => async () => {
        const { origin, scope, owner } = await world;
        return { origin, scope, token: owner.credential };
      }),
      false,
      products,
    );
  } finally {
    stop.resolve();
    const running = worlds.map((world) => world.running);
    await Promise.allSettled(running);
    await rm(directory, { recursive: true, force: true });
    await Promise.all(running);
  }
}
