// Contract hashes are computed here, never committed (issue 2137): the contract version from the
// sources, and drift from a comparison of the checkout with its base commit.
//
//   node scripts/contract-drift.mjs [root]   names each contract changed since the base

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parseSource } from "./boundary-run.mjs";
import { baseCommit } from "./check-test-budget.mjs";

const sourceDirectory = "packages/contracts/src";
const { SyntaxKind } = ts;
const isModuleRequest = (node) =>
  ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier);

// Digest of the parsed syntax tree with explicit nesting, so the pin covers the contract's meaning,
// not its layout. Whitespace, comments, quote style, number spelling, redundant parentheses, arrow
// parameter parentheses, trailing commas, leading union bars, member separators and statement
// semicolons drop out; every token that changes the parse stays. Import and re-export declarations
// and their specifiers are compared as sorted sets, because Biome's import organizer reorders them:
// declarations are hoisted, and contract modules import only each other with no top-level effects.
export function contractDigest(name, text) {
  const file = parseSource(`packages/contracts/src/${name}`, text, true, ts.ScriptKind.TS);
  const leaf = (node) => {
    if (!ts.isLiteralKind(node.kind)) return node.getText(file);
    const propertyName = node.parent && "name" in node.parent && node.parent.name === node;
    if (
      ts.isStringLiteral(node) &&
      propertyName &&
      ts.isIdentifierText(node.text, ts.ScriptTarget.Latest)
    )
      return node.text;
    if (ts.isStringLiteral(node)) return JSON.stringify(node.text);
    return `${SyntaxKind[node.kind]}:${JSON.stringify(node.text)}`;
  };
  const serialize = (node) => {
    if (
      (ts.isParenthesizedExpression(node) && !ts.isOptionalChain(node.expression)) ||
      ts.isParenthesizedTypeNode(node)
    )
      return serialize(node.expression ?? node.type);
    const children = node.getChildren(file);
    if (children.length === 0) return leaf(node);
    const list = node.kind === SyntaxKind.SyntaxList;
    const named = list && (ts.isNamedImports(node.parent) || ts.isNamedExports(node.parent));
    const source = list && ts.isSourceFile(node.parent);
    const union =
      list && (ts.isUnionTypeNode(node.parent) || ts.isIntersectionTypeNode(node.parent));
    const arrow = ts.isArrowFunction(node);
    const typeElement = ts.isTypeElement(node);
    const parts = [];
    const requests = [];
    for (let index = 0; index < children.length; index++) {
      const child = children[index];
      const kind = child.kind;
      const last = index === children.length - 1;
      if (kind >= SyntaxKind.FirstJSDocNode && kind <= SyntaxKind.LastJSDocNode) continue;
      if (arrow && (kind === SyntaxKind.OpenParenToken || kind === SyntaxKind.CloseParenToken))
        continue;
      if (kind === SyntaxKind.SemicolonToken && ((last && !list) || ts.isMappedTypeNode(node)))
        continue;
      if (kind === SyntaxKind.CommaToken && (named || (last && (list || typeElement)))) continue;
      if (union && (kind === SyntaxKind.BarToken || kind === SyntaxKind.AmpersandToken)) continue;
      const text = serialize(child);
      if (source && isModuleRequest(child)) requests.push(text);
      else parts.push(text);
    }
    if (named) return `( ${parts.sort().join(" , ")} )`;
    if (source) return `( ${[...requests.sort(), ...parts].join(" ")} )`;
    return `( ${parts.join(" ")} )`;
  };
  return createHash("sha256").update(serialize(file)).digest("hex");
}
// The checks often revisit the same sources. Compare the exact bytes so
// edits, including ones that leave file metadata unchanged, always recompute the digest.
const digestCache = new Map();
const maxCachedDigests = 256;
function cachedContractDigest(name, text, key = name) {
  const cached = digestCache.get(key);
  if (cached?.text === text) return cached.digest;
  const digest = contractDigest(name, text);
  digestCache.delete(key);
  if (digestCache.size === maxCachedDigests) {
    digestCache.delete(digestCache.keys().next().value);
  }
  digestCache.set(key, { text, digest });
  return digest;
}

async function inventory(names, read) {
  const files = names.filter((name) => name.endsWith(".ts")).sort();
  return Object.fromEntries(
    await Promise.all(
      files.map(async (name) => [name, cachedContractDigest(name, await read(name))]),
    ),
  );
}
export async function contractInventory(root) {
  // Recursive: a contract family may live in its own directory (`graph/index.ts`, issue 543).
  const names = await readdir(path.join(root, sourceDirectory), { recursive: true });
  return inventory(
    names.map((name) => name.split(path.sep).join("/")),
    (name) => readFile(path.join(root, sourceDirectory, name), "utf8"),
  );
}
function gitOutput(root, args, input) {
  return execFileSync("git", args, { cwd: root, input, maxBuffer: 64 * 1024 * 1024 });
}
// The texts of `names` at a commit, by name; a file the commit does not hold is left out.
export function textsAt(root, revision, names) {
  const requests = names.map((name) => `${revision}:${name}\n`).join("");
  const output = gitOutput(root, ["cat-file", "--batch"], requests);
  const texts = {};
  let offset = 0;
  for (const name of names) {
    const end = output.indexOf("\n", offset);
    const size = / blob (\d+)$/u.exec(output.toString("utf8", offset, end))?.[1];
    offset = end + 1;
    if (size === undefined) continue;
    texts[name] = output.toString("utf8", offset, offset + Number(size));
    offset += Number(size) + 1;
  }
  return texts;
}
// The contract sources at a commit, by their path under the source directory.
function contractSourcesAt(root, revision) {
  const names = gitOutput(root, [
    "ls-tree",
    "-rz",
    "--name-only",
    revision,
    "--",
    `${sourceDirectory}/`,
  ])
    .toString()
    .split("\0")
    .filter((name) => name.endsWith(".ts"));
  return Object.fromEntries(
    Object.entries(textsAt(root, revision, names)).map(([name, text]) => [
      name.slice(sourceDirectory.length + 1),
      text,
    ]),
  );
}
export async function contractInventoryAt(root, revision) {
  const sources = contractSourcesAt(root, revision);
  return inventory(Object.keys(sources), (name) => sources[name]);
}
// The contract version is derived from the per-file digests, never hand-assigned, so two
// pull requests that change different contracts merge in either order without predicting each
// other's number (issue 237). Any change to a contract's meaning changes its digest, so it changes
// the version; the same contract set always has the same version.
export function contractVersion(files) {
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
  return `sha256:${createHash("sha256").update(JSON.stringify(sorted)).digest("hex")}`;
}

// The successor scene vocabulary is pinned by one digest of every scene-*.ts contract file: its name
// and each top-level statement except imports, with function declaration bodies left out. Fixes
// inside a decoder function do not move it; a field, type, alias, constant (arrow functions
// included), class body, export, signature or new scene file does. Each file is digested by the
// contract-drift parse, so formatting and comments never count.
export function successorVocabularyDigest(sources) {
  const files = Object.keys(sources)
    .filter((name) => /^scene-[\w-]+\.ts$/u.test(name))
    .sort();
  const digests = files.map((name) => {
    const ast = parseSource(`packages/contracts/src/${name}`, sources[name]);
    const declarations = ast.statements
      .filter((node) => !ts.isImportDeclaration(node))
      .map((node) =>
        ts.isFunctionDeclaration(node) && node.body
          ? `${node.getText(ast).slice(0, node.body.getStart(ast) - node.getStart(ast))};`
          : node.getText(ast),
      );
    return [name, cachedContractDigest(name, declarations.join("\n"), `vocabulary/${name}`)];
  });
  return createHash("sha256").update(JSON.stringify(digests)).digest("hex");
}
export async function contractSources(root) {
  const names = (await readdir(path.join(root, sourceDirectory))).filter((name) =>
    name.endsWith(".ts"),
  );
  return Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [
        name,
        await readFile(path.join(root, sourceDirectory, name), "utf8"),
      ]),
    ),
  );
}

// The scene protocol specification describes these sources: a change to one of them, or to the
// successor vocabulary, is refused unless the same change edits the specification's text.
export const SCENE_SPEC = "docs/protocols/scene-protocol.md";
export const PINNED_SOURCES = [
  "packages/contracts/schema/scene-connection.mjs",
  "packages/contracts/schema/scene-arrival.mjs",
  "packages/contracts/schema/scene-projection.mjs",
  "packages/contracts/schema/scene-interactions.mjs",
  "packages/contracts/schema/scene-browser.mjs",
  "packages/contracts/src/scene-protocol.ts",
  "packages/contracts/src/scene-connection.ts",
  "packages/contracts/src/scene-interactions.ts",
  "packages/contracts/src/scene-arrival.ts",
  "packages/contracts/src/scene-surfaces.ts",
  "packages/contracts/src/scene-versions.ts",
  "packages/contracts/src/scene-wire.ts",
  "packages/contracts/src/browser-protocol.ts",
  "packages/contracts/src/spatial-units.ts",
  "packages/client/src/scene-stream.ts",
  "packages/client/src/world-client.ts",
];
// The checkout, uncommitted files included, against its base: CONTRACT_BASE_COMMIT in CI (the first
// parent of a pull request's or the merge queue's commit), else Pendulum's base, else the merge
// base with origin/main.
function comparisonBase(root, base = baseCommit(root)) {
  if (!base)
    throw new Error(
      "contract drift: no base commit to compare with; fetch origin/main or set CONTRACT_BASE_COMMIT",
    );
  return base;
}
// Compared as the blob git would store: a checkout's line-ending conversion is no edit.
function specificationChanged(root, base) {
  const blob = gitOutput(root, ["hash-object", `--path=${SCENE_SPEC}`, SCENE_SPEC]);
  const before = gitOutput(root, ["ls-tree", base, "--", SCENE_SPEC]);
  return !before.toString().includes(blob.toString().trim());
}
async function changedPinnedSources(root, base) {
  const before = textsAt(root, base, PINNED_SOURCES);
  const changed = [];
  for (const name of PINNED_SOURCES) {
    const text = await readFile(path.join(root, name), "utf8").catch(() => undefined);
    if (text === undefined) throw new Error(`scene protocol specification: ${name} is missing`);
    if (
      before[name] !== text &&
      (before[name] === undefined ||
        contractDigest(name, before[name]) !== contractDigest(name, text))
    )
      changed.push(name);
  }
  return changed;
}
// The vocabulary digest the checkout must have: the base's, or its own once the change edits the
// specification, which is where a vocabulary change is reviewed.
export async function reviewedVocabularyDigest(root, declaredBase) {
  const base = comparisonBase(root, declaredBase);
  return successorVocabularyDigest(
    specificationChanged(root, base) ? await contractSources(root) : contractSourcesAt(root, base),
  );
}
// Names each contract whose meaning differs from the base, so no contract change is silent, and
// refuses a changed scene protocol source whose specification did not change.
export async function checkContractDrift(root, declaredBase) {
  const base = comparisonBase(root, declaredBase);
  const before = await contractInventoryAt(root, base);
  const files = await contractInventory(root);
  const changed = [...new Set([...Object.keys(before), ...Object.keys(files)])]
    .filter((name) => before[name] !== files[name])
    .sort()
    .map((name) => {
      const kind = !(name in before) ? "added" : !(name in files) ? "removed" : "changed";
      return `${kind} ${sourceDirectory}/${name}`;
    });
  const version = contractVersion(files);
  console.log(`contracts ${version}: ${changed.length} differ from ${base}`);
  for (const line of changed) console.log(`  ${line}`);
  // An annotation shows on the pull request; a passing job's log alone is rarely opened.
  if (changed.length && process.env.GITHUB_ACTIONS === "true")
    console.log(`::notice title=Contracts changed::${changed.join(", ")}`);
  const pinned = await changedPinnedSources(root, base);
  if (pinned.length && !specificationChanged(root, base))
    throw new Error(
      `scene protocol specification drift: ${pinned.join(", ")} changed but ${SCENE_SPEC} did not; update ${SCENE_SPEC} for the change`,
    );
  return { version, files, changed };
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  await checkContractDrift(path.resolve(process.argv[2] ?? "."));
