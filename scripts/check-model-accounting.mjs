import "./feature-lists.mjs";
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

function discardsCallback(node, checker, seen = new Set()) {
  const value = resolveValue(node, checker, seen);
  if (!value) return false;
  if (ts.isConditionalExpression(value))
    return (
      discardsCallback(value.whenTrue, checker, seen) ||
      discardsCallback(value.whenFalse, checker, seen)
    );
  if (
    ts.isBinaryExpression(value) &&
    (value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      value.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  )
    return (
      discardsCallback(value.left, checker, seen) || discardsCallback(value.right, checker, seen)
    );
  return value.body && discards(value.body);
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
      ts.isPropertyDeclaration(node) ||
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node) ||
      ts.isMethodDeclaration(node)
    ) {
      const name = ts.isComputedPropertyName(node.name)
        ? checker.getTypeAtLocation(node.name.expression).value
        : node.name.text;
      if (name === "record" || name === "recordDecision" || name === "accounting") {
        const value = name === "accounting" && resolveValue(node, checker);
        const tree = node.getSourceFile();
        const discarded =
          name === "accounting"
            ? value &&
              ts.isStringLiteral(value) &&
              value.text === "settle-with-turn" &&
              tree.fileName !== "apps/runtime/src/actor-model.ts"
            : discardsCallback(node, checker);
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
    const save = row => records.push(row);
    createModelGateway({ accounting: collected });
    const key = "recordDecision";
    createModelGateway({ accounting: { record: save, [key]: () => undefined } });
    createModelGateway({ accounting: { record: save, [key]: save } });
    const recordKey = "record";
    createModelGateway({ accounting: { [recordKey]: ignore } });
    const store = { recordDecision: save };
    const choice = adapter ? save : fallback ? save : ignore;
    createModelGateway({ accounting: { recordDecision: adapter ? () => undefined : store.recordDecision! } });
    createModelGateway({ accounting: { record: choice } });
    createModelGateway({ accounting: { recordDecision: adapter ? save : store.recordDecision! } });
    createModelGateway({ accounting: { recordDecision: save ?? (() => undefined) } });
    createModelGateway({ accounting: { record: ignore || save } });
    createModelGateway({ accounting: { record: save || store.recordDecision, recordDecision: store.recordDecision ?? save } });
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
      `${file}:19: recordDecision discards model accounting`,
      `${file}:22: record discards model accounting`,
      `${file}:25: recordDecision discards model accounting`,
      `${file}:26: record discards model accounting`,
      `${file}:28: recordDecision discards model accounting`,
      `${file}:29: record discards model accounting`,
    ],
  );
  const files = await sourceFiles(root, (name) => name.startsWith("apps/runtime/src/"));
  const problems = accountingProblems(files);
  assert.deepEqual(problems, [], problems.join("\n"));
}

if (import.meta.main) await checkModelAccounting(path.resolve(import.meta.dirname, ".."));
