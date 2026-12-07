import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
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
    const parts = children
      .filter((child, index) => {
        const last = index === children.length - 1;
        if (child.kind >= SyntaxKind.FirstJSDocNode && child.kind <= SyntaxKind.LastJSDocNode)
          return false;
        if (
          ts.isArrowFunction(node) &&
          [SyntaxKind.OpenParenToken, SyntaxKind.CloseParenToken].includes(child.kind)
        )
          return false;
        if (last && child.kind === SyntaxKind.SemicolonToken && !list) return false;
        if (last && child.kind === SyntaxKind.CommaToken && (list || ts.isTypeElement(node)))
          return false;
        return !(
          list &&
          [SyntaxKind.BarToken, SyntaxKind.AmpersandToken].includes(child.kind) &&
          (ts.isUnionTypeNode(node.parent) || ts.isIntersectionTypeNode(node.parent))
        );
      })
      .map((child) => ({ child, text: serialize(child) }));
    if (list && (ts.isNamedImports(node.parent) || ts.isNamedExports(node.parent))) {
      const specifiers = parts.filter(({ child }) => child.kind !== SyntaxKind.CommaToken);
      return `( ${specifiers
        .map(({ text }) => text)
        .sort()
        .join(" , ")} )`;
    }
    if (list && ts.isSourceFile(node.parent)) {
      const requests = parts.filter(({ child }) => isModuleRequest(child)).map(({ text }) => text);
      const body = parts.filter(({ child }) => !isModuleRequest(child)).map(({ text }) => text);
      return `( ${[...requests.sort(), ...body].join(" ")} )`;
    }
    return `( ${parts.map(({ text }) => text).join(" ")} )`;
  };
  return createHash("sha256").update(serialize(file)).digest("hex");
}
// Inventory checks and regeneration often revisit the same sources. Compare the exact bytes so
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
// The contract version is derived from the committed per-file digests, never hand-assigned, so two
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
// contract-drift parse, so formatting and comments never count. The committed value lives in
// `successorVocabulary` of the generated inventory (issue 686), never in a hand-edited file.
export function successorVocabularyDigest(sources) {
  const files = Object.keys(sources)
    .filter((name) => /^scene-[\w-]+\.ts$/u.test(name))
    .sort();
  const digests = files.map((name) => {
    const ast = ts.createSourceFile(name, sources[name], ts.ScriptTarget.Latest, true);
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

// The scene protocol specification describes these sources. Their digests and the digest of the
// specification's text are recorded in the generated inventory, so a protocol change cannot be
// regenerated without its specification in the diff, and no digest is written in the prose.
export const INVENTORY = "scripts/contracts.generated.json";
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
const regenerate = `node scripts/contract-drift.mjs . --generate`;
async function sceneSpecification(root) {
  const sources = {};
  for (const name of PINNED_SOURCES) {
    const text = await readFile(path.join(root, name), "utf8").catch(() => undefined);
    if (text === undefined) throw new Error(`scene protocol specification: ${name} is missing`);
    sources[name] = cachedContractDigest(
      name.startsWith(`${sourceDirectory}/`) ? name.slice(sourceDirectory.length + 1) : name,
      text,
    );
  }
  const document = createHash("sha256")
    .update(await readFile(path.join(root, SCENE_SPEC), "utf8"))
    .digest("hex");
  return { document, sources };
}
async function expectedInventory(root) {
  return {
    files: await contractInventory(root),
    sceneSpecification: await sceneSpecification(root),
    successorVocabulary: successorVocabularyDigest(await contractSources(root)),
  };
}
async function committedInventory(root) {
  return JSON.parse(await readFile(path.join(root, INVENTORY), "utf8"));
}
// The committed inventory's successor vocabulary digest, for the vocabulary pin.
export async function committedVocabularyDigest(root) {
  return (await committedInventory(root)).successorVocabulary;
}
// The entries of two inventories that differ, as `section` or `section.name` paths.
function differences(committed, expected) {
  const changed = [];
  const walk = (left, right, prefix) => {
    for (const key of new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})])) {
      const [a, b] = [left?.[key], right?.[key]];
      const name = prefix ? `${prefix}.${key}` : key;
      if (a && b && typeof a === "object" && typeof b === "object") walk(a, b, name);
      else if (a !== b) changed.push(name);
    }
  };
  walk(committed, expected, "");
  return changed;
}

// Refuses a committed inventory that differs from the sources and the specification, so a contract
// change cannot land without its digest line in the diff; returns the contract version and files.
export async function checkContractDrift(root) {
  const committed = await committedInventory(root);
  const expected = await expectedInventory(root);
  const changed = differences(committed, expected);
  if (changed.length)
    throw new Error(
      `contract drift: regenerate ${INVENTORY} with ${regenerate} (${changed.join(", ")} differ)`,
    );
  return { version: contractVersion(expected.files), files: expected.files };
}
// Refuses to record a changed scene protocol source while the specification text is unchanged
// against the committed inventory, so a protocol change carries its specification change. Only a
// missing inventory skips that rule; one that does not parse (conflict markers, say) or has no
// `sceneSpecification` is refused, so the rule cannot be bypassed by a broken inventory.
// A blank line between entries keeps neighbouring digests in separate merge hunks, so pull requests
// that change adjacent contract files merge without a textual conflict.
export async function generateContractInventory(root) {
  let committed;
  try {
    committed = await committedInventory(root);
  } catch (error) {
    if (error?.code !== "ENOENT")
      throw new Error(
        `${INVENTORY} cannot be read (${error.message}); take the default branch's ${INVENTORY}, then run ${regenerate}`,
      );
  }
  const expected = await expectedInventory(root);
  const previous = committed?.sceneSpecification;
  if (committed && !previous)
    throw new Error(
      `${INVENTORY} has no sceneSpecification; take the default branch's ${INVENTORY}, then run ${regenerate}`,
    );
  if (previous && previous.document === expected.sceneSpecification.document) {
    const changed = PINNED_SOURCES.filter(
      (name) => previous.sources?.[name] !== expected.sceneSpecification.sources[name],
    );
    if (changed.length)
      throw new Error(
        `scene protocol specification drift: ${changed.join(", ")} changed but ${SCENE_SPEC} did not; update ${SCENE_SPEC} for the change, then run ${regenerate}`,
      );
  }
  await writeFile(
    path.join(root, INVENTORY),
    `${JSON.stringify(expected, null, 2).replaceAll(/,\n( +")/gu, ",\n\n$1")}\n`,
  );
  return { version: contractVersion(expected.files), files: expected.files };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.argv[2] ?? ".");
  const generate = process.argv.includes("--generate");
  const { version } = generate
    ? await generateContractInventory(root)
    : await checkContractDrift(root);
  console.log(`contract inventory ${version} ${generate ? "written" : "verified"}`);
}
