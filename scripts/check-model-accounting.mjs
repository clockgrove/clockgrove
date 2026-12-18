import assert from "node:assert/strict";
import path from "node:path";
import ts from "typescript";
import { sourceFiles } from "./check-browser-tests.mjs";

function discards(node) {
  if (ts.isBlock(node)) return node.statements.every(discards);
  if (ts.isEmptyStatement(node)) return true;
  if (ts.isReturnStatement(node) && !node.expression) return true;
  if (
    ts.isExpressionStatement(node) ||
    ts.isReturnStatement(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isAwaitExpression(node) ||
    ts.isAsExpression(node)
  )
    return discards(node.expression);
  if (ts.isVoidExpression(node)) return discards(node.expression);
  if (ts.isCallExpression(node))
    return node.expression.getText() === "Promise.resolve" && node.arguments.every(discards);
  return (
    ts.isIdentifier(node) ||
    ts.isLiteralExpression(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword
  );
}

function resolveValue(node, checker, seen = new Set()) {
  if (!node || seen.has(node)) return;
  seen.add(node);
  if (ts.isShorthandPropertyAssignment(node))
    return resolveValue(
      checker.getShorthandAssignmentValueSymbol(node)?.valueDeclaration,
      checker,
      seen,
    );
  if (
    ts.isVariableDeclaration(node) ||
    ts.isPropertyAssignment(node) ||
    ts.isPropertyDeclaration(node)
  )
    return resolveValue(node.initializer, checker, seen);
  const value = ts.skipOuterExpressions(node);
  if (!ts.isIdentifier(value) && !ts.isPropertyAccessExpression(value)) return value;
  const symbol = checker.getSymbolAtLocation(value);
  const target = symbol?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  return resolveValue(target?.valueDeclaration, checker, seen);
}

function propertyValue(node, name, checker) {
  const property = checker.getTypeAtLocation(node).getProperty(name);
  return resolveValue(property?.valueDeclaration, checker);
}

function recordsDecisions(options, checker) {
  const sink = propertyValue(options, "accounting", checker);
  if (!sink) return false;
  // A factory's declared ModelAccountingSink type makes recordDecision optional.
  const hasCallback = (value) => {
    const body = value && propertyValue(value, "recordDecision", checker)?.body;
    return Boolean(body && !discards(body));
  };
  if (ts.isCallExpression(sink)) {
    const body = checker.getResolvedSignature(sink)?.declaration?.body;
    if (!body) return false;
    if (!ts.isBlock(body)) return hasCallback(resolveValue(body, checker));
    const results = [];
    ts.forEachReturnStatement(body, (statement) => {
      results.push(resolveValue(statement.expression, checker));
    });
    return results.length > 0 && results.every(hasCallback);
  }
  return hasCallback(sink);
}

function accountingProblems(files) {
  const options = { noLib: true, noResolve: true, types: [], allowJs: true };
  const host = ts.createCompilerHost(options, true);
  const sources = new Map(files);
  host.fileExists = (name) => sources.has(path.relative(".", name));
  host.directoryExists = () => true;
  host.getSourceFile = (name) => {
    const source = sources.get(name);
    if (source !== undefined)
      return ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  };
  const program = ts.createProgram([...sources.keys()], options, host);
  const checker = program.getTypeChecker();
  const problems = [];
  function visit(node) {
    if (
      ts.isObjectLiteralExpression(node) &&
      checker.getTypeAtLocation(node).getProperty("decisionAliases") &&
      !recordsDecisions(node, checker)
    ) {
      const tree = node.getSourceFile();
      const line = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      problems.push(`${tree.fileName}:${line}: decisionAliases requires recordDecision`);
    }
    if (
      ts.isPropertyDeclaration(node) ||
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node) ||
      ts.isMethodDeclaration(node)
    ) {
      const name = ts.isComputedPropertyName(node.name)
        ? checker.getTypeAtLocation(node.name.expression).value
        : node.name.text;
      if (name === "record" || name === "recordDecision" || name === "accounting") {
        const value = resolveValue(node, checker);
        const tree = node.getSourceFile();
        const discarded =
          name === "accounting"
            ? value &&
              ts.isStringLiteral(value) &&
              value.text === "settle-with-turn" &&
              tree.fileName !== "apps/runtime/src/actor-model.ts"
            : value?.body && discards(value.body);
        if (discarded) {
          const line = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          problems.push(`${tree.fileName}:${line}: ${name} discards model accounting`);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  for (const tree of program.getSourceFiles()) visit(tree);
  return problems;
}

export async function checkModelAccounting(root) {
  const file = "apps/runtime/src/example.ts";
  assert.deepEqual(
    accountingProblems([
      [
        file,
        `createModelGateway({ accounting: {
      record: () => undefined,
      async recordDecision(row) { void row; }
    } });
    const sink = { record() {}, recordDecision: async () => Promise.resolve() };
    const collected = { record: row => void records.push(row) };
    // accounting: { record: () => undefined }
    const ignore = () => {};
    const record = (row) => void row;
    createModelGateway({ accounting: { record, recordDecision: ignore } });
    const discarded = { record: () => false };
    class Sink {
      record = () => undefined;
      recordDecision = async row => { void row; };
    }
    const accounting = collected;
    const options = { decisionAliases: [alias], accounting };
    createModelGateway(options);
    createModelGateway({ decisionAliases: [alias], accounting: { record: save } });
    createModelGateway({ decisionAliases: [alias], accounting: { recordDecision: undefined } });
    function factory() { if (enabled) return collected; return good; }
    createModelGateway({ decisionAliases: [alias], accounting: factory() });
    const save = row => records.push(row);
    const good = { record: save, recordDecision: save };
    createModelGateway({ decisionAliases: [alias], accounting: good });
    createModelGateway({ accounting: collected });
    const key = "recordDecision";
    createModelGateway({ decisionAliases: [alias], accounting: { record: save, [key]: () => undefined } });
    createModelGateway({ decisionAliases: [alias], accounting: { record: save, [key]: save } });
    const recordKey = "record";
    createModelGateway({ accounting: { [recordKey]: ignore } });
    `,
      ],
    ]),
    [
      `${file}:2: record discards model accounting`,
      `${file}:3: recordDecision discards model accounting`,
      `${file}:5: record discards model accounting`,
      `${file}:5: recordDecision discards model accounting`,
      `${file}:10: record discards model accounting`,
      `${file}:10: recordDecision discards model accounting`,
      `${file}:11: record discards model accounting`,
      `${file}:13: record discards model accounting`,
      `${file}:14: recordDecision discards model accounting`,
      `${file}:17: decisionAliases requires recordDecision`,
      `${file}:19: decisionAliases requires recordDecision`,
      `${file}:20: decisionAliases requires recordDecision`,
      `${file}:22: decisionAliases requires recordDecision`,
      `${file}:28: decisionAliases requires recordDecision`,
      `${file}:28: recordDecision discards model accounting`,
      `${file}:31: record discards model accounting`,
    ],
  );
  const files = await sourceFiles(root, (name) => name.startsWith("apps/runtime/src/"));
  const problems = accountingProblems(files);
  assert.deepEqual(problems, [], problems.join("\n"));
}

if (import.meta.main) await checkModelAccounting(path.resolve(import.meta.dirname, ".."));
