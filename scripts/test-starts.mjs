// Classify the harness, including setup performed before the first test callback.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const starters = new Map();
for (const [kind, names] of Object.entries({
  database:
    "withDisposableDatabase startDatabase startPostgres startPostgreSQL createDatabase startDatabaseServer PostgreSqlContainer PGlite DatabaseSync",
  server:
    "listen createServer createHttpServer createHttpsServer startServer startDesk createDeskServer serve Miniflare unstable_dev startWorker createTestIssuer",
  browser: "launch launchPersistentContext launchServer connectOverCDP launchBrowser startBrowser",
  world:
    "living startWorkers runInWorkers runExecutable spawnExecutable startWorld launchWorld runWorld bootWorld startLocalWorld withLocalWorld localWorld createWorld withWorld createPrivateGameWorld createInMemoryWorldHost runScenario runNamedScenario runSimulation runNativeWorldOwnerJourney runNativeWorldOwnerProcess withNativeWorldOwner openPrivateGames openGameStore",
  package: "installRuntime installPackage installPackages installTarball runInstalledPackage",
}))
  for (const name of names.split(" ")) starters.set(name, kind);

function inspect(file, text) {
  const source = ts.createSourceFile(
    file,
    text ?? readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
  );
  const aliases = new Map();
  const helpers = [];
  let kind;
  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      if (specifier.startsWith(".")) {
        const helper = path.resolve(path.dirname(file), specifier);
        const target = [helper, helper.replace(/\.js$/u, ".ts"), helper + ".ts"].find(existsSync);
        if (target && /\/tests?\/.*\.[cm]?[jt]s$/u.test(target)) helpers.push(target);
      }
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings))
        for (const item of bindings.elements)
          if (item.propertyName) aliases.set(item.name.text, item.propertyName.text);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const expression = node.expression;
      const name = ts.isIdentifier(expression) ? expression.text : expression.name?.text;
      kind = starters.get(aliases.get(name) ?? name);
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
  visit(source);
  return { kind, helpers };
}

export function startProblems(root, entries, example) {
  const cache = new Map();
  function launch(file, seen) {
    if (seen.has(file)) return;
    seen.add(file);
    if (!cache.has(file)) cache.set(file, inspect(file, example));
    const { kind, helpers } = cache.get(file);
    if (kind) return kind;
    for (const helper of helpers) {
      const result = launch(helper, seen);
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
