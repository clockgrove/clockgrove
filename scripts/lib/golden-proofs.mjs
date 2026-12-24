// The proof ledger of `pnpm run goldens:regenerate` (scripts/regenerate-goldens.mjs). A unit (one golden
// and the replay that proves it) is described by the digests of what it depends on: its pack's bytes,
// its scenario, its committed reference and the simulation code. After a replay proves the reference,
// the command records those digests; a later run skips a unit whose digests are recorded. The ledger is
// keyed by content, so a directory shared by several checkouts never skips a unit wrongly.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, freemem } from "node:os";
import { join, relative } from "node:path";

/** Decision: each unit keeps its last eight proofs, enough for a few branches sharing one ledger. */
const PROOFS_PER_UNIT = 8;
/**
 * Decision: memory one simulation may need. The largest Node peak budget in
 * scripts/ci/qualify-wave1-long-runs.mjs is 934 MiB (test-world, one year); the rest is headroom for the
 * workerd process a small pack's replay starts.
 */
export const MEMORY_PER_REPLAY = 1.5 * 2 ** 30;
/** The parts of a unit's digest, in the order a replay reason names them. */
export const PARTS = ["pack", "scenario", "reference", "code"];
const CHANGED = {
  pack: "pack changed",
  scenario: "scenario changed",
  reference: "reference changed",
  code: "simulation code changed",
};

const sha256 = () => createHash("sha256");

/** SHA-256 of a file's bytes, or "absent". */
export function fileDigest(path) {
  try {
    return sha256().update(readFileSync(path)).digest("hex");
  } catch (error) {
    if (error?.code === "ENOENT") return "absent";
    throw error;
  }
}

/** Every file under `directory` by sorted relative path, as the simulator's pack reader walks it. */
function walk(directory, prefix = "", found = []) {
  let entries;
  try {
    entries = readdirSync(join(directory, prefix), { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return found;
    throw error;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) walk(directory, path, found);
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

/** Digest of named byte strings: each name and its bytes, length-prefixed. */
function namedDigest(entries) {
  const hash = sha256();
  for (const [name, bytes] of entries) {
    const label = Buffer.from(name);
    hash.update(`${label.length}:`).update(label).update(`${bytes.length}:`).update(bytes);
  }
  return hash.digest("hex");
}

/** The pack bytes a simulation reads: manifest.json and every file under resources/. */
export function packDigest(directory) {
  const resources = join(directory, "resources");
  return namedDigest([
    ["manifest.json", readFileSync(join(directory, "manifest.json"))],
    ...walk(resources).map((path) => [`resources/${path}`, readFileSync(join(resources, path))]),
  ]);
}

/** The JSON files directly in `directory` (scenarios/ or goldens/), each name with its bytes. */
export function directoryDigest(directory, skip = () => false) {
  let names;
  try {
    names = readdirSync(directory).sort();
  } catch (error) {
    if (error?.code === "ENOENT") return "absent";
    throw error;
  }
  return namedDigest(
    names
      .filter((name) => !skip(name))
      .map((name) => {
        const path = join(directory, name);
        let bytes = Buffer.from("(not a file)");
        try {
          bytes = readFileSync(path);
        } catch {}
        return [name, bytes];
      }),
  );
}

/**
 * The names directly in `directory` (goldens/ for a pack's checks, which read only which references
 * exist), a directory's name marked with a trailing slash.
 */
export function namesDigest(directory, skip = () => false) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return "absent";
    throw error;
  }
  return namedDigest(
    entries
      .filter((entry) => !skip(entry.name))
      .map((entry) => [`${entry.name}${entry.isFile() ? "" : "/"}`, Buffer.alloc(0)])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/**
 * The simulation code: every source file esbuild bundles from the replay worker and the workerd entry
 * (workspace sources and third-party modules, by path and bytes), the Node version, and the manifests
 * of the esbuild that compiles the sources and of the Wrangler, Miniflare and workerd that run workerd.
 */
export async function codeDigest(repoRoot) {
  const simulator = join(repoRoot, "packages", "simulator");
  const require = createRequire(join(simulator, "package.json"));
  const esbuild = require("esbuild");
  const result = await esbuild.build({
    absWorkingDir: repoRoot,
    entryPoints: ["scripts/lib/golden-replay-worker.mjs", "packages/simulator/cli/worker.ts"],
    bundle: true,
    write: false,
    metafile: true,
    platform: "node",
    format: "esm",
    outdir: join(repoRoot, ".scenario-outputs", "code-digest"),
    external: ["esbuild"],
    logLevel: "silent",
  });
  const files = Object.keys(result.metafile.inputs).sort();
  const entries = files.map((file) => [file, readFileSync(join(repoRoot, file))]);
  const manifest = (resolve, name) => {
    try {
      const path = realpathSync(resolve(`${name}/package.json`));
      return [relative(repoRoot, path), readFileSync(path)];
    } catch {
      return [`${name}/package.json`, Buffer.from("absent")];
    }
  };
  const wrangler = manifest(require.resolve, "wrangler");
  const fromWrangler = createRequire(join(repoRoot, wrangler[0])).resolve;
  const miniflare = manifest(fromWrangler, "miniflare");
  const fromMiniflare = createRequire(join(repoRoot, miniflare[0])).resolve;
  entries.push(
    ["node", Buffer.from(process.version)],
    manifest(require.resolve, "esbuild"),
    wrangler,
    miniflare,
    manifest(fromMiniflare, "workerd"),
  );
  return { digest: namedDigest(entries), files };
}

/** What a replay reads beside the bundled code: packs, dependency versions and the replay itself. */
const REPLAY_INPUTS =
  /^(?:worlds\/|packages\/simulator\/test\/(?:fixtures|conformance)\/|scripts\/(?:regenerate-goldens|lib\/golden-[^/]+|ci\/qualify-wave1-long-run[^/]*)\.mjs$|pnpm-(?:lock|workspace)\.yaml$|\.node-version$|(?:.+\/)?(?:package|tsconfig[^/]*)\.json$)/;

/**
 * The replay inputs this checkout changes from the main branch it holds, committed or not: a golden
 * none of them touch was already checked on main. While a merge of main is being finished, main is
 * the side being merged. Null when git cannot say, and then nothing may be left out.
 */
export function changedReplayInputs(repoRoot, codeFiles, main = "origin/main") {
  const git = (...args) => {
    const run = spawnSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    return run.status === 0 ? run.stdout : null;
  };
  let base = git("merge-base", "HEAD", main)?.trim();
  if (!base) return null;
  const merging = git("rev-parse", "--verify", "--quiet", "MERGE_HEAD")?.trim();
  const merged = merging && git("merge-base", merging, main)?.trim();
  if (merged && git("merge-base", "--is-ancestor", base, merged) !== null) base = merged;
  const changed = git("diff", "--name-only", "--no-renames", "-z", base);
  const untracked = git("ls-files", "--others", "--exclude-standard", "--full-name", "-z");
  if (changed === null || untracked === null) return null;
  const code = new Set(codeFiles);
  return [...new Set(`${changed}${untracked}`.split("\0"))]
    .filter((path) => path !== "" && (!path.endsWith(".md") || path.includes("/resources/")))
    .filter((path) => code.has(path) || REPLAY_INPUTS.test(path))
    .sort();
}

/** The ledger file of one unit, named by its id's digest. */
const ledgerFile = (directory, id) =>
  join(directory, `${sha256().update(id).digest("hex").slice(0, 32)}.json`);

function readProofs(directory, id) {
  try {
    const document = JSON.parse(readFileSync(ledgerFile(directory, id), "utf8"));
    return document.unit === id && Array.isArray(document.proofs) ? document.proofs : [];
  } catch {
    return [];
  }
}

const same = (a, b) => PARTS.every((part) => a[part] === b[part]);

/**
 * Whether a unit with these digests must be replayed, and why: `{ replay: false, reason, proof }` when a
 * run recorded the same digests (and each fact named in `needs`, such as the rule ids a scenario emitted
 * an intent for), else `{ replay: true, reason }` naming what changed since its last proof.
 */
export function decide(directory, id, digests, needs = []) {
  const proofs = readProofs(directory, id);
  const proof = proofs.find((entry) => same(entry, digests));
  if (proof !== undefined && needs.every((fact) => Array.isArray(proof[fact])))
    return { replay: false, reason: "unchanged since it was last proven", proof };
  if (proof !== undefined) return { replay: true, reason: "its proof records no rule intents" };
  if (proofs.length === 0) return { replay: true, reason: "never proven with this ledger" };
  const last = proofs[0];
  const changed = PARTS.filter((part) => last[part] !== digests[part]).map((part) => CHANGED[part]);
  return { replay: true, reason: changed.join(", ") };
}

/**
 * Records that a replay proved the unit with these digests, with the facts it found (`intents`,
 * `ruleIds`); newest first, at most eight.
 */
export function recordProof(directory, id, digests, facts = {}) {
  mkdirSync(directory, { recursive: true });
  const entry = { ...Object.fromEntries(PARTS.map((part) => [part, digests[part]])), ...facts };
  const proofs = [entry, ...readProofs(directory, id).filter((proof) => !same(proof, entry))];
  const file = ledgerFile(directory, id);
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(
    temporary,
    `${JSON.stringify({ unit: id, proofs: proofs.slice(0, PROOFS_PER_UNIT) }, null, 2)}\n`,
  );
  renameSync(temporary, file);
}

/**
 * How many simulations run at once: the available processors, or as many as the available memory
 * holds at MEMORY_PER_REPLAY each, whichever is fewer, and never more than `requested`.
 */
export function replayLimit(requested = Number.POSITIVE_INFINITY) {
  const memory =
    typeof process.availableMemory === "function"
      ? Math.min(freemem(), process.availableMemory())
      : freemem();
  const processors = availableParallelism();
  const byMemory = Math.floor(memory / MEMORY_PER_REPLAY);
  return {
    jobs: Math.max(1, Math.min(processors, byMemory, requested)),
    processors,
    memoryGiB: memory / 2 ** 30,
  };
}
