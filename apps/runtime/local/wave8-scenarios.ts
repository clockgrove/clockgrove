import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
      bundleHash: reference.bundleHash,
      sha256: reference.sha256,
    },
  };
}

async function replays(
  candidate: string,
  owner: () => Promise<Owner>,
  staging: boolean,
  products: boolean,
) {
  const { ids, runs } = await plans();
  const results = [];
  const journal = [];
  let version: string | undefined;
  for (const { pack, scenario } of runs) {
    const product = products && scenario !== "neutral-conformance";
    const { input, expected, reference } = await load(pack, scenario);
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
    if (product) journal.push({ pack, ...expected, plans: journalEvidence(reference, actual) });
    else assert.equal(actual, undefined);
    assert(typeof result.version === "string");
    if (staging) assert(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(result.version));
    else assert.equal(result.version, "hosted only");
    version ??= result.version;
    assert.deepEqual(result, { candidate, version, ...expected });
    results.push({ pack, ...expected });
  }
  // The entry counts only neutral-conformance toward the tenth scenario's assertions.
  const primary = results.slice(0, ids.length);
  const assertions = primary.reduce((total, result) => total + result.assertions, 0);
  assert.equal(assertions, 195);
  if (products) assert.equal(journal.length, 11);
  return {
    version,
    ids,
    assertions,
    primary,
    additional: results.slice(ids.length),
    ...(products ? { journal } : {}),
  };
}

export function hostedScenarioReplays(
  candidate: string,
  owner: () => Promise<Owner>,
  products = false,
) {
  return replays(candidate, owner, true, products);
}

export async function localScenarioReplays(candidate: string, products = false) {
  const { runLocalWorld } = await import("./world.js");
  const ready = Promise.withResolvers<LocalWorldReady>();
  const stop = Promise.withResolvers<void>();
  const running = runLocalWorld(
    {
      // Product runs need the reference tenant free and the Journal long-run session bound.
      ...(products
        ? {
            pack: path.dirname(FIXTURE_PACK),
            qualificationTenants: await qualificationTenants(),
            sessionMs: 15 * 60_000,
          }
        : { pack: FIXTURE_PACK, sessionMs: timeout }),
      port: 0,
      onRuntimeLog: () => {},
    },
    ready.resolve,
    stop.promise,
  );
  try {
    const world = await Promise.race([ready.promise, running]);
    assert(world);
    return await replays(
      candidate,
      async () => ({ origin: world.origin, scope: world.scope, token: world.owner.credential }),
      false,
      products,
    );
  } finally {
    stop.resolve();
    await running;
  }
}
