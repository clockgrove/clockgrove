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

function callback(node, checker) {
  if (ts.isMethodDeclaration(node)) return node;
  const shorthand = ts.isShorthandPropertyAssignment(node);
  const expression = shorthand ? node.name : ts.skipOuterExpressions(node.initializer);
  if (!ts.isIdentifier(expression)) return expression;
  const symbol = shorthand
    ? checker.getShorthandAssignmentValueSymbol(node)
    : checker.getSymbolAtLocation(expression);
  const declaration = symbol?.valueDeclaration;
  if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer)
    return ts.skipOuterExpressions(declaration.initializer);
  return declaration;
}

function accountingProblems(files) {
  const options = { noLib: true, noResolve: true, types: [], allowJs: true };
  const host = ts.createCompilerHost(options, true);
  const sources = new Map(files);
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
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node) ||
      ts.isMethodDeclaration(node)
    ) {
      const name = ts.isComputedPropertyName(node.name)
        ? node.name.expression.text
        : node.name.text;
      if (name === "record" || name === "recordDecision" || name === "accounting") {
        const value = callback(node, checker);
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
    ],
  );
  const files = await sourceFiles(root, (name) => name.startsWith("apps/runtime/src/"));
  const problems = accountingProblems(files);
  assert.deepEqual(problems, [], problems.join("\n"));
}

if (import.meta.main) await checkModelAccounting(path.resolve(import.meta.dirname, ".."));
