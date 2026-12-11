import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertSupportedPgvectorVersion,
  assertSupportedPostgresVersion,
} from "../database/lib.mjs";
import {
  assertPassingReceiptFacts,
  nativeRecoveryCommand,
  sameCommand,
} from "./canonical-commands.mjs";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * #381: the runtime/tool identity the repository installs, as the native journey resolves it: Node
 * and pnpm from the root manifest, Wrangler's exact root pin, and the Miniflare and workerd that
 * Wrangler resolves from the frozen lockfile. A dependency update moves the expectation with it.
 */
export function installedNativeTools(root = repository) {
  const read = (file) => JSON.parse(readFileSync(file, "utf8"));
  const manifest = read(path.join(root, "package.json"));
  const wrangler = createRequire(path.join(root, "package.json")).resolve("wrangler/package.json");
  const miniflare = createRequire(wrangler).resolve("miniflare/package.json");
  const workerd = read(createRequire(miniflare).resolve("workerd/package.json")).version;
  // workerd 1.YYYYMMDD.n reports its compatibility date as `workerd YYYY-MM-DD`.
  const date = /^1\.(\d{4})(\d{2})(\d{2})\./u.exec(workerd);
  assert(date, `native recovery unrecognised workerd version ${workerd}`);
  return {
    node: manifest.engines.node,
    pnpm: manifest.packageManager.replace(/^pnpm@/u, ""),
    wrangler: manifest.devDependencies.wrangler,
    miniflare: read(miniflare).version,
    workerdPackage: workerd,
    workerd: `workerd ${date[1]}-${date[2]}-${date[3]}`,
  };
}

export function validateNativeRecoveryProof(
  proof,
  candidate,
  lockfileDigest,
  tools = installedNativeTools(),
) {
  assert(proof && typeof proof === "object", "native recovery proof missing");
  assert(candidate.clean, "native recovery requires frozen clean candidate");
  assert.equal(proof.commit, candidate.commit, "native recovery candidate mismatch");
  assert.equal(proof.tree, candidate.tree, "native recovery tree mismatch");
  assert.equal(proof.surface, "native-local", "native recovery cannot prove hosted execution");
  assert.equal(proof.lockfileDigest, lockfileDigest, "native recovery lockfile mismatch");
  assert.deepEqual(
    proof.schemas,
    ["clockgrove", "clockgrove_management"],
    "complete canonical authority comparison required",
  );
  assert.equal(
    proof.comparison,
    "exact-all-world-management-rows",
    "native recovery comparison scope mismatch",
  );
  for (const key of ["beforeDigest", "afterDigest", "bundleDigest"])
    assert(
      /^sha256:[a-f0-9]{64}$/u.test(proof[key]),
      "native recovery comparison identity missing",
    );
  assert.equal(
    proof.beforeDigest,
    proof.afterDigest,
    "native recovery canonical comparison changed",
  );
  assert.deepEqual(
    proof.tools,
    {
      ...tools,
      postgres: proof.tools.postgres,
      pgvector: proof.tools.pgvector,
    },
    "native recovery unsupported runtime/tool identity",
  );
  assertSupportedPostgresVersion(proof.tools.postgres, "native recovery postgres");
  assertSupportedPgvectorVersion(proof.tools.pgvector, "native recovery pgvector");
  assert.deepEqual(
    proof.storageLoss,
    {
      persistedOwners: ["world", "space", "actor-agent"],
      persistedFiles: 3,
      removedFiles: 3,
      absentBeforeRestart: true,
    },
    "native recovery actual storage loss missing",
  );
  assert.equal(
    proof.duplicateCounts,
    "1|1|1|correlation-runtime",
    "native recovery duplicate outcome changed",
  );
  for (const fact of [
    "canonicalPreserved",
    "staleLocalReconciled",
    "missingReadyRouteRefused",
    "staleRequestEpochsRefused",
  ])
    assert.equal(proof[fact], true, `native recovery ${fact} missing`);
  assert.deepEqual(
    proof.pending,
    [
      "Actual missed/duplicate/reordered Queue or webhook effects",
      "Hosted qualification",
      "Independent exact-candidate review",
      "Full Wave 0 acceptance",
    ],
    "native recovery retained obligations changed",
  );
  assert.deepEqual(
    Object.keys(proof).sort(),
    [
      "commit",
      "tree",
      "surface",
      "lockfileDigest",
      "bundleDigest",
      "schemas",
      "tools",
      "storageLoss",
      "comparison",
      "beforeDigest",
      "afterDigest",
      "canonicalPreserved",
      "duplicateCounts",
      "staleLocalReconciled",
      "missingReadyRouteRefused",
      "staleRequestEpochsRefused",
      "pending",
    ].sort(),
    "unsupported native recovery claims",
  );
  return proof;
}

export function nativeRecoveryReceipt(candidate, artifacts, results) {
  const receipt = results.find((result) => sameCommand(result.command, nativeRecoveryCommand));
  const artifact = artifacts.find((artifact) => artifact.path === "native-recovery.json");
  if (receipt?.status !== "passed" || !artifact || !candidate.clean) return null;
  assertPassingReceiptFacts(receipt, candidate, nativeRecoveryCommand);
  assert(
    artifacts.some(
      (artifact) =>
        artifact.path === "native-recovery.log" && artifact.digest === receipt.outputDigest,
    ),
    "native recovery retained log mismatch",
  );
  return { receipt, artifact };
}
