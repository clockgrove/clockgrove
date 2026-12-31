import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { parseSource } from "./boundary-run.mjs";

// The runner constructs commands and observes events. Only the kernel dispatches acts.
// Check references too, so moving a handler into a table or behind a constant still fails.
function scenarioUse(file, node) {
  const parent = node.parent;
  const comparison =
    ts.isBinaryExpression(parent) && parent.right === node ? parent.left.getText() : undefined;
  const call = ts.isCallExpression(parent) ? parent.expression.getText() : undefined;
  switch (file) {
    case "scenario/engine.ts":
      switch (node.text) {
        case "world.advance":
          return call === "makeCommand" || call === "entry";
        case "character.go":
          return (
            comparison === "String(command.type)" &&
            ts.isConditionalExpression(parent.parent) &&
            parent.parent.whenTrue.getText() === "goingFrom(state, command, by)"
          );
        case "containment.put":
          return ts.findAncestor(
            node,
            (n) => ts.isVariableDeclaration(n) && n.name.getText() === "MOVED_OBJECT_TYPES",
          );
        case "talk":
          return ts.isPropertyAssignment(parent) && parent.name.getText() === "key";
        case "answer":
          return call === "entry";
        case "ask":
          return (
            comparison === "step.kind" ||
            (ts.isPropertyAssignment(parent) && parent.name.getText() === "kind")
          );
      }
      break;
    case "scenario/document.ts":
      return (
        (node.text === "world.advance" && comparison === "type") ||
        (node.text === "ask" &&
          (ts.isLiteralTypeNode(parent) ||
            ts.isCaseClause(parent) ||
            comparison === "member.kind")) ||
        (["name", "question"].includes(node.text) && ts.isArrayLiteralExpression(parent))
      );
    case "scene-projection.ts":
      return node.text === "talk" && call === "enabled";
    case "scenario/maintenance.ts":
      return (
        node.text === "observe" &&
        ts.isMethodDeclaration(parent) &&
        parent.parent.name?.text === "ScenarioMaintenance"
      );
    case "host.ts":
      if (ts.isMethodDeclaration(parent))
        return (
          ["observe", "talk"].includes(node.text) && ts.isReturnStatement(parent.parent.parent)
        );
      if (node.text === "talk") return call === "refuse";
      return (
        node.text === "ask" &&
        ["questionStep.kind", "entry.kind", "question?.kind"].includes(comparison)
      );
    case "scenario/memory-answers.ts":
      return (
        (node.text === "question" &&
          (comparison === "regard.response" ||
            ts.findAncestor(
              node,
              (n) => ts.isVariableDeclaration(n) && n.name.getText() === "MET_WITH",
            ))) ||
        (node.text === "answer" &&
          ts.isMethodDeclaration(parent) &&
          parent.parent.name?.text === "MemoryQuestion")
      );
    case "scenario/summary.ts":
      return node.text === "make" && comparison === "payload.change";
    case "genesis.ts":
      return node.text === "play" && comparison === "pack.clockPolicy.time";
    case "away-report.ts":
      return node.text === "give" && (call === "side" || ts.isLiteralTypeNode(parent));
  }
  return false;
}

// Bare keys such as "name" are common data fields. A method or a function-valued
// property keyed by an act can also dispatch it without ever spelling a string.
function handlerKey(node) {
  const parent = node.parent;
  if (!ts.isIdentifier(node) || parent.name !== node) return false;
  return (
    ts.isMethodDeclaration(parent) ||
    (ts.isPropertyAssignment(parent) &&
      (ts.isArrowFunction(parent.initializer) || ts.isFunctionExpression(parent.initializer)))
  );
}

// A new action switch need not use a registered name yet (for instance a resident order).
function actionBranch(node) {
  const parent = node.parent;
  const selector = ts.isCaseClause(parent)
    ? parent.parent.parent.expression
    : ts.isBinaryExpression(parent)
      ? parent.left === node
        ? parent.right
        : parent.left
      : undefined;
  return (
    selector &&
    ts.isPropertyAccessExpression(selector) &&
    ["kind", "type"].includes(selector.name.text) &&
    ts.isIdentifier(selector.expression) &&
    ["act", "action", "command", "order"].includes(selector.expression.text)
  );
}

export async function checkSimulatorActs(root) {
  await import("../packages/simulator/cli/typescript-hooks.mjs");
  const { worldRegistryIdentity, VISITOR_ACT_KINDS } = await import(
    "../packages/kernel/src/index.ts"
  );
  await import("../apps/runtime/src/guest-tools/index.ts");
  const { playedActs } = await import("../apps/runtime/src/guest-tools/played-acts.ts");
  const { visitorFamilies } = await import("../packages/application/src/visitor/registered.ts");
  const commands = new Set(worldRegistryIdentity().commands.map(([type]) => type));
  assert(
    commands.size && visitorFamilies.length && VISITOR_ACT_KINDS.length && playedActs.size,
    "empty production command or visitor registry",
  );
  for (const family of visitorFamilies) for (const type of family.commands) commands.add(type);
  const acts = new Set([...VISITOR_ACT_KINDS, ...playedActs.keys()]);
  const frozen = JSON.parse(
    readFileSync(path.join(root, "scripts/private-game-engine.json"), "utf8"),
  );
  const directory = "packages/simulator/src/";
  const cwd = path.join(root, directory);
  const errors = [];
  const required = new Set([
    "host.ts createInMemoryWorldHost -> createPlanExecution",
    "scenario/run.ts runScenario -> executePlan",
    "scenario/engine.ts executePlan -> createPlanExecution",
    "scenario/engine.ts applyCall -> executeLive",
    "scenario/engine.ts executeLive -> executeWorldKernel",
  ]);
  for (const file of globSync("**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", { cwd }).sort()) {
    const source = parseSource(directory + file, readFileSync(path.join(cwd, file), "utf8"));
    const legacy = Object.hasOwn(frozen, directory + file);
    function visit(node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const caller = ts.findAncestor(node, ts.isFunctionDeclaration);
        if (caller) required.delete(`${file} ${caller.name?.text} -> ${node.expression.text}`);
      }
      if (
        (ts.isStringLiteralLike(node) || handlerKey(node)) &&
        (commands.has(node.text) || (!legacy && (acts.has(node.text) || actionBranch(node)))) &&
        !scenarioUse(file, node)
      ) {
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        errors.push(`${file}:${line} references ${node.text} outside kernel dispatch`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  for (const edge of required) errors.push(`Missing production call: ${edge}`);
  assert.equal(errors.length, 0, errors.join("\n"));
}

if (import.meta.main) await checkSimulatorActs(path.resolve(import.meta.dirname, ".."));
