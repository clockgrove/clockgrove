import type { PolicyReading, VisitorDeclaration } from "../declaration.js";
import { fail, readAll, unreadIn } from "../errors.js";
import { list, spokenLine, unique } from "../validation/policy-fields.js";
import { exact, isRecord, nonNegativeInteger, text } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    residentDecisions: { policy: "residentDecisions" };
  }
}

interface ResidentDecision {
  readonly id: string;
  readonly actorId: string;
  readonly spaceId: string;
  readonly when: { readonly kind: "enter" } | { readonly kind: "act"; readonly label: string };
  readonly model?: { readonly alias: string; readonly maxCostMicrousd: number };
  readonly choices: readonly {
    readonly id: string;
    readonly label: string;
    readonly cue?: "trust" | "doubt";
    readonly effect:
      | { readonly kind: "say"; readonly line: string }
      | { readonly kind: "quiet" }
      | { readonly kind: "go"; readonly exit: string };
  }[];
  readonly fallback: string;
}

declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly residentDecisions?: readonly ResidentDecision[];
  }
}

function trigger(value: unknown, path: string): ResidentDecision["when"] {
  if (isRecord(value) && value.kind === "act") {
    const raw = exact(value, ["kind", "label"], [], path, "INVALID_POLICY");
    return { kind: "act", label: spokenLine(raw.label, path + ".label") };
  }
  const raw = exact(value, ["kind"], [], path, "INVALID_POLICY");
  if (raw.kind !== "enter") fail("INVALID_POLICY", path + ".kind", "expected enter or act");
  return { kind: "enter" };
}

function effect(
  value: unknown,
  path: string,
  exits: ReadonlySet<string>,
): ResidentDecision["choices"][number]["effect"] {
  if (isRecord(value) && value.kind === "say") {
    const raw = exact(value, ["kind", "line"], [], path, "INVALID_POLICY");
    return { kind: "say", line: spokenLine(raw.line, path + ".line") };
  }
  if (isRecord(value) && value.kind === "go") {
    const raw = exact(value, ["kind", "exit"], [], path, "INVALID_POLICY");
    const exit = text(raw.exit, path + ".exit", "INVALID_POLICY");
    if (!exits.has(exit))
      fail("INVALID_POLICY", path + ".exit", "expected an exit from the decision space");
    return { kind: "go", exit };
  }
  const raw = exact(value, ["kind"], [], path, "INVALID_POLICY");
  if (raw.kind !== "quiet") fail("INVALID_POLICY", path + ".kind", "expected say, go or quiet");
  return { kind: "quiet" };
}

function model(value: unknown, path: string) {
  const raw = exact(value, ["alias", "maxCostMicrousd"], [], path, "INVALID_POLICY");
  const alias = text(raw.alias, path + ".alias", "INVALID_POLICY");
  const maxCostMicrousd = nonNegativeInteger(
    raw.maxCostMicrousd,
    path + ".maxCostMicrousd",
    "INVALID_POLICY",
  );
  if (!maxCostMicrousd)
    fail("INVALID_POLICY", path + ".maxCostMicrousd", "expected a positive spending ceiling");
  return { alias, maxCostMicrousd };
}

function readDecisions(
  value: unknown,
  path: string,
  { policy, entityIds, report }: PolicyReading,
): ResidentDecision[] {
  if (!policy.livingOnly && !unreadIn(policy).has("livingOnly"))
    fail("INVALID_POLICY", path, "resident decisions require livingOnly");
  const points = list(value, path);
  if (!points.length) fail("INVALID_POLICY", path, "expected at least one decision");
  const ids = new Set<string>();
  const triggers = new Set<string>();
  const rooms = new Map(
    policy.spaces.map((room) => [room.id, new Set(room.exits.map((exit) => exit.name))]),
  );
  return readAll(report, points, (point, i) => {
    const at = path + "[" + i + "]";
    const raw = exact(
      point,
      ["id", "actorId", "spaceId", "when", "choices", "fallback"],
      ["model"],
      at,
      "INVALID_POLICY",
    );
    const id = unique(raw.id, at + ".id", ids);
    const actorId = text(raw.actorId, at + ".actorId", "INVALID_POLICY");
    if (!entityIds.has(actorId))
      fail("INVALID_POLICY", at + ".actorId", "expected a visitor entity");
    const spaceId = text(raw.spaceId, at + ".spaceId", "INVALID_POLICY");
    const exits = rooms.get(spaceId);
    if (!exits) fail("INVALID_POLICY", at + ".spaceId", "expected a visitor space");
    const when = trigger(raw.when, at + ".when");
    const key = JSON.stringify([spaceId, when.kind === "act" ? when.label.toLowerCase() : null]);
    if (triggers.has(key)) fail("INVALID_POLICY", at + ".when", "duplicate trigger in this space");
    triggers.add(key);
    const names = new Set<string>();
    const choices: ResidentDecision["choices"] = list(raw.choices, at + ".choices").map(
      (item, j) => {
        const here = at + ".choices[" + j + "]";
        const choice = exact(item, ["id", "label", "effect"], ["cue"], here, "INVALID_POLICY");
        const cue = choice.cue;
        if (cue !== undefined && cue !== "trust" && cue !== "doubt")
          fail("INVALID_POLICY", here + ".cue", "expected trust or doubt");
        return {
          id: unique(choice.id, here + ".id", names),
          ...(cue !== undefined && { cue }),
          label: spokenLine(choice.label, here + ".label"),
          effect: effect(choice.effect, here + ".effect", exits),
        };
      },
    );
    if (choices.length < 2)
      fail("INVALID_POLICY", at + ".choices", "expected at least two alternatives");
    const fallback = text(raw.fallback, at + ".fallback", "INVALID_POLICY");
    const selected = choices.find((choice) => choice.id === fallback);
    if (!selected || selected.effect.kind === "go")
      fail(
        "INVALID_POLICY",
        at + ".fallback",
        "expected a choice that remains possible if exits close",
      );
    return {
      id,
      actorId,
      spaceId,
      when,
      choices,
      fallback,
      ...(Object.hasOwn(raw, "model") && { model: model(raw.model, at + ".model") }),
    };
  });
}

export const residentDecisionsDeclaration: VisitorDeclaration<"residentDecisions"> = {
  id: "residentDecisions",
  policy: { residentDecisions: { read: readDecisions } },
};
