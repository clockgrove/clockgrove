// Determinism boundary (docs/runbooks/development.md): the deterministic packages' sources may not
// reach the wall clock, entropy, the environment, timers or I/O. One TypeScript program resolves
// every value reference with the type checker, so an alias or a lookalike resolves to the
// declaration it reaches, and a local name that shadows a global does not.
import { contents, prove } from "./rule-proofs.mjs";
import "./feature-lists.mjs";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";

const deterministicPackages = ["domain", "kernel", "world-pack-sdk", "simulator"];
const negativeFixture = "packages/kernel/test/negative-boundaries/ambient-globals.txt";
// Local names, parameters and imports that shadow refused globals; every line passes.
const shadowFixture = "packages/kernel/test/negative-boundaries/shadowed-globals.txt";

const forbiddenGlobals = new Map(
  Object.entries({
    "wall clock": ["Date", "performance", "Temporal"],
    entropy: ["crypto", "Crypto", "SubtleCrypto"],
    environment: ["process", "Deno", "Bun", "navigator", "Intl"],
    timers: [
      "setTimeout",
      "setInterval",
      "setImmediate",
      "queueMicrotask",
      "requestAnimationFrame",
      "requestIdleCallback",
      "clearTimeout",
      "clearInterval",
      "clearImmediate",
      "cancelAnimationFrame",
      "cancelIdleCallback",
      "MessageChannel",
      "MessagePort",
      "scheduler",
    ],
    "input or output": [
      "fetch",
      "WebSocket",
      "WebSocketPair",
      "XMLHttpRequest",
      "EventSource",
      "BroadcastChannel",
      "Worker",
      "SharedWorker",
      "localStorage",
      "sessionStorage",
      "indexedDB",
      "caches",
      "console",
      "require",
      "module",
      "__dirname",
      "__filename",
    ],
    "ambient global": ["globalThis", "window", "self", "global"],
    "code evaluation": ["eval", "Function"],
    "garbage collection observation": ["WeakRef", "FinalizationRegistry"],
  }).flatMap(([rule, names]) => names.map((name) => [name, rule])),
);
const forbiddenLocaleMembers = new Set([
  "toLocaleString",
  "toLocaleDateString",
  "toLocaleTimeString",
  "toLocaleUpperCase",
  "toLocaleLowerCase",
  "localeCompare",
]);
/**
 * Platform members that reach a forbidden capability, by name, with the variable, interface or class
 * that declares them (any owner when `owners` is empty) and the rule they break.
 */
const forbiddenMembers = new Map([
  ["random", { owners: ["Math"], rule: "randomness" }],
  ["getRandomValues", { owners: ["Crypto"], rule: "entropy" }],
  ["randomUUID", { owners: ["Crypto"], rule: "entropy" }],
  ["timeout", { owners: ["AbortSignal"], rule: "timers" }],
  ["waitAsync", { owners: ["Atomics"], rule: "timers" }],
  ["lastModified", { owners: ["File"], rule: "wall clock" }],
  ["timeStamp", { owners: ["Event"], rule: "wall clock" }],
  // `x.constructor.constructor` reaches the Function constructor, which evaluates code.
  ["constructor", { owners: [], rule: "code evaluation" }],
  ...[...forbiddenLocaleMembers].map((name) => [name, { owners: [], rule: "locale" }]),
]);
const ambientRuleNames = [
  ...new Set([
    ...forbiddenGlobals.values(),
    "randomness",
    "locale",
    "node built-in module",
    "dynamic import",
    "import.meta",
  ]),
];
const nodeBuiltinModules = new Set(createRequire(import.meta.url)("node:module").builtinModules);

function isNodeBuiltinSpecifier(specifier) {
  return specifier.startsWith("node:") || nodeBuiltinModules.has(specifier);
}

function isPlatformDeclaration(program, symbol) {
  return (symbol.declarations ?? []).some((declaration) => {
    const file = declaration.getSourceFile();
    return (
      program.isSourceFileDefaultLibrary(file) || /[\\/]@types[\\/]node[\\/]/u.test(file.fileName)
    );
  });
}

function referenceRules(program, checker, node) {
  let symbol;
  if (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node) {
    symbol = checker.getShorthandAssignmentValueSymbol(node.parent);
  } else {
    symbol = checker.getSymbolAtLocation(node);
  }
  const isMember = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
  const rules = symbolRules(program, checker, symbol, isMember, node.text);
  if (rules.length > 0) return rules;
  if (!isMember) return escapingOwnerRules(program, checker, node, symbol);
  const global = globalMemberRules(program, checker, node.parent.expression, node.text);
  if (global.length > 0) return global;
  return castRules(program, checker, node.parent.expression, symbol, node.text);
}

/**
 * A forbidden global read as a member of the global object: `globalThis.fetch`, `window["Date"]`.
 * The global object itself is refused too; this names the global the read resolves to.
 */
function globalMemberRules(program, checker, receiver, key) {
  const rule = key === undefined ? undefined : forbiddenGlobals.get(key);
  if (rule === undefined) return [];
  const operand = uncast(receiver);
  if (!ts.isIdentifier(operand)) return [];
  const ownerRules = symbolRules(
    program,
    checker,
    checker.getSymbolAtLocation(operand),
    false,
    operand.text,
  );
  return ownerRules.some((owner) => owner.rule === "ambient global") ? [{ rule, global: key }] : [];
}

/** The resolved global a forbidden member read names: `Math.random`, or `constructor` for any owner. */
function memberGlobal(member, name) {
  return member.owners.length > 0 ? `${member.owners[0]}.${name}` : name;
}

/**
 * Platform globals that own a forbidden member (`Math` owns `random`), with the rule that member breaks.
 * `crypto` is not here: the global itself is refused.
 */
const forbiddenMemberOwners = new Map(
  [...forbiddenMembers.values()].flatMap(({ owners, rule }) =>
    owners.filter((owner) => !forbiddenGlobals.has(owner)).map((owner) => [owner, rule]),
  ),
);

/**
 * A forbidden member's owner used as a value anywhere but as the receiver of a member read
 * whose key the detector can see: `const M: { random(): number } = Math`, `draw(Math)`,
 * `Math as { random(): number }`, `Object.values(Math)`. A structural type or an argument hides
 * the platform declaration from every later member read, so the owner may not escape.
 */
function escapingOwnerRules(program, checker, node, symbol) {
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const rule = symbol && forbiddenMemberOwners.get(symbol.name);
  if (rule === undefined || !isPlatformDeclaration(program, symbol)) return [];
  if (!/^(?:global\.)?[^.]+$/u.test(checker.getFullyQualifiedName(symbol))) return [];
  let use = node;
  while (
    ts.isParenthesizedExpression(use.parent) ||
    ts.isNonNullExpression(use.parent) ||
    ts.isSatisfiesExpression(use.parent)
  ) {
    use = use.parent;
  }
  const parent = use.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === use) return [];
  if (
    ts.isElementAccessExpression(parent) &&
    parent.expression === use &&
    literalKey(parent.argumentExpression) !== undefined
  ) {
    return [];
  }
  // `const { random } = Math`: each key is visible and checked by `keyedRules`.
  if (
    ts.isVariableDeclaration(parent) &&
    parent.initializer === use &&
    ts.isObjectBindingPattern(parent.name) &&
    parent.name.elements.every(
      (element) =>
        !element.dotDotDotToken && literalKey(element.propertyName ?? element.name) !== undefined,
    )
  ) {
    return [];
  }
  return [{ rule, global: symbol.name }];
}

/** `expression` without the parentheses, casts, `satisfies` and `!` around it. */
function uncast(expression) {
  let node = expression;
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  ) {
    node = node.expression;
  }
  return node;
}

/**
 * A forbidden member read through a cast or an untyped value: `(Math as any).random()`,
 * `(Math as unknown as { random(): number }).random()`, `(5 as any).toLocaleString()`,
 * `Object.getPrototypeOf(f).constructor`. When the member is not a platform declaration, it is
 * refused if the receiver is typed `any`, or if the cast's operand has the platform member.
 */
function castRules(program, checker, receiver, symbol, name) {
  const member = forbiddenMembers.get(name);
  if (member === undefined) return [];
  if (symbol?.declarations && isPlatformDeclaration(program, symbol)) return [];
  const found = [{ rule: member.rule, global: memberGlobal(member, name) }];
  if (checker.getTypeAtLocation(receiver).flags & ts.TypeFlags.Any) return found;
  const operand = uncast(receiver);
  if (operand === receiver) return [];
  const type = checker.getApparentType(checker.getTypeAtLocation(operand));
  const property = checker.getPropertyOfType(type, name);
  return symbolRules(program, checker, property, true, name).length > 0 ||
    (type.flags & ts.TypeFlags.Any) !== 0
    ? found
    : [];
}

/** The variable, interface or class a member is declared in (`@types/node` types `AbortSignal` as a variable). */
function ownerName(declaration) {
  for (let node = declaration.parent; node; node = node.parent) {
    if (
      ts.isVariableDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isClassDeclaration(node)
    ) {
      return node.name && ts.isIdentifier(node.name) ? node.name.text : undefined;
    }
  }
  return undefined;
}

function symbolRules(program, checker, symbol, isMember, name) {
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  // `globalThis` is the one global the compiler resolves to a symbol with no declarations.
  if (!isMember && symbol?.escapedName === "globalThis" && !symbol.declarations?.length) {
    return [{ rule: "ambient global", global: "globalThis" }];
  }
  if (!symbol || symbol.declarations === undefined) {
    if (isMember) return [];
    // An unresolved bare name is a global the compiler has no declaration for (Deno, window, ...).
    const rule = forbiddenGlobals.get(name);
    return rule === undefined || symbol !== undefined ? [] : [{ rule, global: name }];
  }
  if (!isPlatformDeclaration(program, symbol)) {
    // A local ambient declaration (`declare const performance: …`) hides the platform global it
    // names but reaches the same value at run time, so it is refused by name.
    const rule = isMember ? undefined : forbiddenGlobals.get(symbol.name);
    const ambient = symbol.declarations.some(
      (declaration) => declaration.flags & ts.NodeFlags.Ambient,
    );
    return rule !== undefined && ambient ? [{ rule, global: symbol.name }] : [];
  }
  if (!isMember && /^(?:global\.)?[^.]+$/u.test(checker.getFullyQualifiedName(symbol))) {
    const rule = forbiddenGlobals.get(symbol.name);
    return rule === undefined ? [] : [{ rule, global: symbol.name }];
  }
  const member = isMember ? forbiddenMembers.get(symbol.name) : undefined;
  if (member === undefined) return [];
  const owner = symbol.declarations
    .map(ownerName)
    .find((name) => member.owners.length === 0 || member.owners.includes(name));
  return owner === undefined && member.owners.length > 0
    ? []
    : [
        {
          rule: member.rule,
          global: owner === undefined ? symbol.name : `${owner}.${symbol.name}`,
        },
      ];
}

/** Literal text of a property key: `"random"`, `random`, `["random"]`, `` `random` ``. */
function literalKey(node) {
  if (node === undefined) return undefined;
  if (ts.isComputedPropertyName(node)) return literalKey(node.expression);
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) {
    return node.text;
  }
  return undefined;
}

/** The rules a member read by its key's text off `target`'s type would break. */
function keyedMemberRules(program, checker, target, key) {
  if (key === undefined) return [];
  const type = checker.getTypeAtLocation(target);
  const property = checker.getPropertyOfType(checker.getApparentType(type), key);
  const rules = symbolRules(program, checker, property, true, key);
  if (rules.length > 0) return rules;
  const global = globalMemberRules(program, checker, target, key);
  return global.length > 0 ? global : castRules(program, checker, target, property, key);
}

const reflectiveReaders =
  /^(?:Reflect\.(?:get|getOwnPropertyDescriptor)|ObjectConstructor\.getOwnPropertyDescriptor)$/u;

/**
 * Members reached by a key rather than a `.name`: `Math["random"]`, `const { random } = Math`,
 * `Reflect.get(Math, "random")`. Each key is resolved on the type it is read from.
 */
function keyedRules(program, checker, node) {
  if (ts.isElementAccessExpression(node)) {
    return keyedMemberRules(program, checker, node.expression, literalKey(node.argumentExpression));
  }
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken) {
    return keyedMemberRules(
      program,
      checker,
      node.parent,
      literalKey(node.propertyName ?? node.name),
    );
  }
  if (ts.isCallExpression(node) && node.arguments.length >= 2) {
    const callee = checker.getSymbolAtLocation(
      ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression,
    );
    if (!callee || !isPlatformDeclaration(program, callee)) return [];
    if (!reflectiveReaders.test(checker.getFullyQualifiedName(callee))) return [];
    return keyedMemberRules(program, checker, node.arguments[0], literalKey(node.arguments[1]));
  }
  return [];
}

function isValueIdentifier(node) {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent)) return true;
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent) ||
      ts.isPropertyAccessEntityNameExpression(parent) ||
      ts.isBindingElement(parent) ||
      ts.isLabeledStatement(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isExportSpecifier(parent) ||
      ts.isNamespaceImport(parent) ||
      ts.isImportClause(parent)) &&
    (parent.name === node || parent.propertyName === node)
  ) {
    return false;
  }
  if (ts.isQualifiedName(parent) || ts.isJsxAttribute(parent)) return false;
  return !(ts.isDeclaration(parent) && parent.name === node);
}

/** Every reference in `sourceFile` that reaches ambient state: its rule, resolved global and position. */
function ambientViolations(program, sourceFile) {
  const checker = program.getTypeChecker();
  const found = [];
  function report(node, { rule, global }) {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    found.push({ rule, global, line: line + 1, column: character + 1 });
  }
  function checkSpecifier(node, specifier) {
    if (specifier && ts.isStringLiteralLike(specifier) && isNodeBuiltinSpecifier(specifier.text)) {
      report(node, { rule: "node built-in module", global: specifier.text });
    }
  }
  function visit(node) {
    // Type positions never execute; `implements`/interface `extends` heritage is type-only too.
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
    if (
      ts.isExpressionWithTypeArguments(node) &&
      (ts.isInterfaceDeclaration(node.parent.parent) ||
        node.parent.token === ts.SyntaxKind.ImplementsKeyword)
    ) {
      return;
    }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      checkSpecifier(node, node.moduleSpecifier);
    } else if (ts.isExternalModuleReference(node)) {
      checkSpecifier(node, node.expression);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      report(node, { rule: "dynamic import", global: "import()" });
    } else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      report(node, { rule: "import.meta", global: "import.meta" });
    } else if (ts.isIdentifier(node) && isValueIdentifier(node)) {
      for (const found of referenceRules(program, checker, node)) report(node, found);
    } else {
      for (const found of keyedRules(program, checker, node)) report(node, found);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return found;
}

function createAmbientProgram(root, rootNames, virtualFiles = new Map()) {
  const configPath = path.join(root, "tsconfig.base.json");
  const { config } = ts.readConfigFile(configPath, ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(
    { compilerOptions: { ...config.compilerOptions, types: ["node"], noEmit: true } },
    ts.sys,
    root,
    undefined,
    configPath,
  );
  const host = ts.createCompilerHost(options, true);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (fileName) => virtualFiles.has(fileName) || fileExists(fileName);
  host.readFile = (fileName) => virtualFiles.get(fileName) ?? readFile(fileName);
  host.getSourceFile = (fileName, languageVersion, ...rest) => {
    const text = virtualFiles.get(fileName);
    return text === undefined
      ? getSourceFile(fileName, languageVersion, ...rest)
      : ts.createSourceFile(fileName, text, languageVersion, true);
  };
  return ts.createProgram({ rootNames, options, host });
}

/** `file:line:column: global (rule)` for each violation, in file order. */
function violationProblems(root, program, files) {
  const problems = [];
  for (const file of files) {
    const sourceFile = program.getSourceFile(file);
    assert.ok(sourceFile, `${path.relative(root, file)}: not part of the program`);
    for (const { rule, global, line, column } of ambientViolations(program, sourceFile)) {
      problems.push(`${path.relative(root, file)}:${line}:${column}: ${global} (${rule})`);
    }
  }
  return problems;
}

async function typeScriptSources(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await typeScriptSources(entryPath)));
    if (entry.isFile() && /\.[cm]?tsx?$/u.test(entry.name)) files.push(entryPath);
  }
  return files;
}

/**
 * Proves the detector on its fixtures before trusting it on the tree: every line of the negative
 * fixture is refused unless it says `// allowed`, an allowed line reports nothing, a line that says
 * `// refuses A, B` resolves to exactly the globals A and B, and nothing in the shadow fixture is refused.
 */
async function assertNegativeFixtureIsRejected(root) {
  const virtualFiles = new Map();
  for (const fixture of [negativeFixture, shadowFixture]) {
    virtualFiles.set(
      path.join(root, `${fixture}.ts`),
      await readFile(path.join(root, fixture), "utf8"),
    );
  }
  const virtualPath = path.join(root, `${negativeFixture}.ts`);
  const program = createAmbientProgram(root, [...virtualFiles.keys()], virtualFiles);
  const shadowFile = program.getSourceFile(path.join(root, `${shadowFixture}.ts`));
  assert.ok(shadowFile, `${shadowFixture}: not part of the program`);
  // An import that does not resolve has no symbol and would pass for the wrong reason.
  const unresolved = program
    .getSemanticDiagnostics(shadowFile)
    .filter((diagnostic) => diagnostic.code === 2307 || diagnostic.code === 2305)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  assert.deepEqual(unresolved, [], `${shadowFixture}: imports must resolve`);
  assert.deepEqual(
    ambientViolations(program, shadowFile).map(({ global, line }) => `${line}: ${global}`),
    [],
    `${shadowFixture}: detector rejected a name that shadows a global`,
  );
  const sourceFile = program.getSourceFile(virtualPath);
  assert.ok(sourceFile, `${negativeFixture}: not part of the program`);
  const violations = ambientViolations(program, sourceFile);
  const detected = new Set(violations.map(({ rule }) => rule));
  for (const rule of ambientRuleNames) {
    if (!detected.has(rule)) throw new Error(`${negativeFixture}: detector did not reject ${rule}`);
  }
  const lines = (virtualFiles.get(virtualPath) ?? "").split("\n");
  lines.forEach((text, index) => {
    const line = index + 1;
    const globals = new Set(violations.filter((found) => found.line === line).map((f) => f.global));
    const where = `${negativeFixture}:${line}`;
    if (text.includes("// allowed")) {
      assert.deepEqual([...globals], [], `${where}: detector rejected an allowed use`);
      return;
    }
    if (!text.trim() || /^export \{/u.test(text)) return;
    if (globals.size === 0) throw new Error(`${where}: detector accepted ${text.trim()}`);
    const expected = text.match(/\/\/ refuses (.+)$/u)?.[1];
    if (expected !== undefined) {
      assert.deepEqual(
        [...globals].sort(),
        expected
          .split(",")
          .map((name) => name.trim())
          .sort(),
        `${where}: detector resolved ${text.trim()} to other globals`,
      );
    }
  });
  if (!lines.some((text) => text.includes("// allowed"))) {
    throw new Error(`${negativeFixture}: no allowed use to prove acceptance`);
  }
}

/**
 * Refuses every reference in the deterministic packages' `src` that reaches the wall clock,
 * entropy, the environment, timers or I/O, after proving the detector on its negative fixture.
 * There is no allowance list: an allowed use would be a reviewed entry here naming its file and reason.
 */
export async function checkDeterminism(root) {
  await prove(
    import.meta.url,
    "ambient",
    contents([negativeFixture, shadowFixture, "tsconfig.base.json"]),
    () => assertNegativeFixtureIsRejected(root),
  );
  const files = [];
  for (const packageName of deterministicPackages) {
    files.push(...(await typeScriptSources(path.join(root, "packages", packageName, "src"))));
  }
  const problems = violationProblems(root, createAmbientProgram(root, files), files);
  if (problems.length > 0) {
    throw new Error(
      `determinism boundary: ${problems.length} reference(s) to ambient state in ${deterministicPackages.join(", ")}:\n${problems.join("\n")}`,
    );
  }
}
