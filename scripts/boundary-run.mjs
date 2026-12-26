// Only the aggregate runner shares work. Standalone checks and concurrent runs
// never inherit another invocation's source snapshots or dependency graphs.
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

const active = new AsyncLocalStorage();
const require = createRequire(import.meta.url);
let compiler;

export async function withBoundaryRun(root, check, { onParse, onScan } = {}) {
  const trees = new Map();
  const scans = [];
  try {
    return await active.run({ root, trees, scans, onParse, onScan }, check, () => trees.clear());
  } finally {
    // A library may keep async resources alive after the last check.
    trees.clear();
    scans.length = 0;
  }
}

// Syntax readers borrow a read-only tree with parent links. Never pass it
// to a Program: binding writes to nodes. Keep distinct versions for planted
// defects and comparisons against git, even when their paths are identical.
export function parseSource(file, text, parents = true, kind) {
  // check-secrets also runs before installation, without a compiler.
  compiler ??= require("typescript");
  const run = active.getStore();
  if (!run)
    return compiler.createSourceFile(file, text, compiler.ScriptTarget.Latest, parents, kind);
  const name = path.resolve(run.root, file);
  const scriptKind = kind ?? (compiler.getScriptKindFromFileName(file) || compiler.ScriptKind.TS);
  let versions = run.trees.get(name);
  if (!versions) {
    versions = [];
    run.trees.set(name, versions);
  }
  const found = versions.find((tree) => tree.scriptKind === scriptKind && tree.text === text);
  if (found) return found;
  run.onParse?.(name);
  const tree = compiler.createSourceFile(file, text, compiler.ScriptTarget.Latest, true, kind);
  versions.push(tree);
  return tree;
}

// All callers pass data options. Snapshot before dependency-cruiser can
// normalize them, including the optional resolver and any temporary baseDir.
export function scanDependencies(files, options, resolver, transpiler) {
  const args = [files, options, resolver, transpiler];
  const run = active.getStore();
  const prior = run?.scans.find((scan) => isDeepStrictEqual(scan.args, args));
  if (prior) return prior.result;
  run?.onScan?.(files);
  const result = import("dependency-cruiser").then(({ cruise }) => cruise(...args));
  run?.scans.push({ args: structuredClone(args), result });
  return result;
}
