// Classify the harness, including setup performed before the first test callback.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const starters = new Map();
for (const [kind, names] of Object.entries({
  database:
    "withDisposableDatabase openDatabase startDatabase startPostgres startPostgreSQL createDatabase startDatabaseServer PostgreSqlContainer PGlite DatabaseSync",
  server:
    "listen WebSocketServer createServer createHttpServer createHttpsServer startServer startDesk createDeskServer serve Miniflare unstable_dev startWorker createTestIssuer",
  browser: "connectOverCDP launchBrowser startBrowser",
  world:
    "localWorldBirth openLiveWorld LiveWorld PrivateGameHost living startWorkers runInWorkers runExecutable spawnExecutable startWorld launchWorld runWorld bootWorld startLocalWorld withLocalWorld localWorld createWorld withWorld createPrivateGameWorld createInMemoryWorldHost runScenario runNamedScenario runSimulation runNativeWorldOwnerJourney runNativeWorldOwnerProcess withNativeWorldOwner openPrivateGames openGameStore",
  package: "installRuntime installPackage installPackages installTarball runInstalledPackage",
}))
  for (const name of names.split(" ")) starters.set(name, kind);

function inspect(file, text, symbol) {
  const source = ts.createSourceFile(
    file,
    text ?? readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
  );
  const aliases = new Map();
  const helpers = [];
  // A shared fixture may export both a pure input builder and a world runner.
  // Follow the referenced declarations, skipping unrelated function bodies.
  const functions = new Map();
  const used = new Set();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name)
      functions.set(statement.name.text, statement);
    if (ts.isVariableStatement(statement))
      for (const decl of statement.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        )
          functions.set(decl.name.text, decl.initializer);
      }
  }
  let kind;
  function visit(node) {
    if (ts.isIdentifier(node)) used.add(node.text);
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const bindings = node.importClause?.namedBindings;
      if (specifier.startsWith(".") && !node.importClause?.isTypeOnly) {
        const helper = path.resolve(path.dirname(file), specifier);
        const target = [helper, helper.replace(/\.js$/u, ".ts"), helper + ".ts"].find(existsSync);
        if (target && /\/tests?\/.*\.[cm]?[jt]s$/u.test(target)) {
          if (bindings && ts.isNamedImports(bindings)) {
            for (const item of bindings.elements)
              if (!item.isTypeOnly)
                helpers.push([target, item.propertyName?.text ?? item.name.text, item.name.text]);
          } else helpers.push([target]);
        }
      }
      if (bindings && ts.isNamedImports(bindings))
        for (const item of bindings.elements)
          if (item.propertyName) aliases.set(item.name.text, item.propertyName.text);
      return;
    }
    if (
      ts.isStringLiteral(node) &&
      /(?:^|\/)(?:check-world-pack|decision-shadow(?:-runner)?)\.mjs$/u.test(node.text)
    )
      kind = "world";
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const expression = node.expression;
      const name = ts.isIdentifier(expression) ? expression.text : expression.name?.text;
      const method = aliases.get(name) ?? name;
      // BrowserType can launch a browser, a server or a persistent context.
      kind = /^launch(?:Server|[A-Z]\w*Context)?$/u.test(method) ? "browser" : starters.get(method);
      if (/^(?:run|exec|spawn)(?:File)?(?:Sync)?$/u.test(name)) {
        const command = node.getText(source);
        if (/\b(?:database\/verify|initdb|pg_ctl|postgres|psql)\b/u.test(command))
          kind = "database";
        if (/\b(?:npm|pnpm|yarn|npx)\b.*\b(?:install|ci|exec|add)\b/su.test(command))
          kind = "package";
        if (
          /\b(?:confrontation-proof\.mjs|replay-[a-z-]+\.mjs|chromium|firefox|webkit)\b/u.test(
            command,
          )
        )
          kind = "browser";
        if (/\b(?:dev:world|start-world|play:world)\b/u.test(command)) kind = "world";
      }
    }
    if (!kind) ts.forEachChild(node, visit);
    return kind;
  }
  if (!symbol) visit(source);
  else {
    used.add(symbol);
    for (const statement of source.statements) {
      if (ts.isFunctionDeclaration(statement)) continue;
      if (
        ts.isVariableStatement(statement) &&
        statement.declarationList.declarations.every((decl) => functions.has(decl.name.text))
      )
        continue;
      visit(statement);
      if (kind) break;
    }
    for (const name of used) {
      if (kind) break;
      const fn = functions.get(name);
      if (fn) visit(fn);
    }
  }
  return { kind, helpers: helpers.filter(([, , local]) => !local || used.has(local)) };
}

export function startProblems(root, entries, example) {
  const cache = new Map();
  function launch(file, seen, symbol) {
    const key = file + "#" + (symbol ?? "");
    if (seen.has(key)) return;
    seen.add(key);
    if (!cache.has(key)) cache.set(key, inspect(file, example, symbol));
    const { kind, helpers } = cache.get(key);
    if (kind) return kind;
    for (const [helper, imported] of helpers) {
      const result = launch(helper, seen, imported);
      if (result) return result;
    }
  }
  const problems = [];
  for (const [name, entry] of entries) {
    if (entry.tier !== 0) continue;
    const file = path.resolve(root, name);
    if (!example && !existsSync(file)) continue;
    const kind = /^(?:packages\/(?:world-toolchain|create-clockgrove))\//u.test(name)
      ? "installed package"
      : name.includes(".postgres.test.") && /^(?:apps\/runtime|tests\/infra)\//u.test(name)
        ? "database"
        : launch(file, new Set());
    if (kind)
      problems.push(
        `${name}: starts ${kind === "installed package" ? "an" : "a"} ${kind}; set test-tier: 1 and add test-reason`,
      );
  }
  return problems;
}
