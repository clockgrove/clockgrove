import type { PolicyReading, VisitorDeclaration } from "../declaration.js";
import { fail, readAll, readEach, readTogether, unreadIn } from "../errors.js";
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

type Choice = ResidentDecision["choices"][number];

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
  /** Absent where the decision's space is unknown. */
  exits: ReadonlySet<string> | undefined,
): Choice["effect"] {
  if (isRecord(value) && value.kind === "say") {
    const raw = exact(value, ["kind", "line"], [], path, "INVALID_POLICY");
    return { kind: "say", line: spokenLine(raw.line, path + ".line") };
  }
  if (isRecord(value) && value.kind === "go") {
    const raw = exact(value, ["kind", "exit"], [], path, "INVALID_POLICY");
    const exit = text(raw.exit, path + ".exit", "INVALID_POLICY");
    if (exits && !exits.has(exit))
      fail("INVALID_POLICY", path + ".exit", "expected an exit from the decision space");
    return { kind: "go", exit };
  }
  const raw = exact(value, ["kind"], [], path, "INVALID_POLICY");
  if (raw.kind !== "quiet") fail("INVALID_POLICY", path + ".kind", "expected say, go or quiet");
  return { kind: "quiet" };
}

function model(value: unknown, path: string) {
  return readTogether<NonNullable<ResidentDecision["model"]>>((attempt, report) => {
    const raw = exact(value, ["alias", "maxCostMicrousd"], [], path, "INVALID_POLICY", report);
    const alias = attempt(() => text(raw.alias, path + ".alias", "INVALID_POLICY"));
    const at = path + ".maxCostMicrousd";
    const maxCostMicrousd = attempt(() =>
      nonNegativeInteger(raw.maxCostMicrousd, at, "INVALID_POLICY"),
    );
    if (maxCostMicrousd === 0) report("INVALID_POLICY", at, "expected a positive spending ceiling");
    return { alias, maxCostMicrousd };
  });
}

function readChoice(
  item: unknown,
  at: string,
  names: Set<string>,
  exits: ReadonlySet<string> | undefined,
) {
  return readTogether<Choice>((attempt, report) => {
    const needed = ["id", "label", "effect"];
    const choice = exact(item, needed, ["cue"], at, "INVALID_POLICY", report);
    const cue = (["trust", "doubt"] as const).find((one) => one === choice.cue);
    if (choice.cue !== undefined && !cue)
      report("INVALID_POLICY", at + ".cue", "expected trust or doubt");
    return {
      id: attempt(() => unique(choice.id, at + ".id", names)),
      ...(cue && { cue }),
      label: attempt(() => spokenLine(choice.label, at + ".label")),
      effect: attempt(() => effect(choice.effect, at + ".effect", exits)),
    };
  });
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
  return readAll(report, points, (point, i) =>
    readTogether<ResidentDecision>((attempt, tell) => {
      const at = path + "[" + i + "]";
      const raw = exact(
        point,
        ["id", "actorId", "spaceId", "when", "choices", "fallback"],
        ["model"],
        at,
        "INVALID_POLICY",
        tell,
      );
      const words = (key: string) =>
        attempt(() => text(raw[key], `${at}.${key}`, "INVALID_POLICY"));
      const id = attempt(() => unique(raw.id, at + ".id", ids));
      const actorId = words("actorId");
      if (actorId !== undefined && !entityIds.has(actorId))
        tell("INVALID_POLICY", at + ".actorId", "expected a visitor entity");
      const spaceId = words("spaceId");
      const exits = spaceId === undefined ? undefined : rooms.get(spaceId);
      if (spaceId !== undefined && !exits)
        tell("INVALID_POLICY", at + ".spaceId", "expected a visitor space");
      const when = attempt(() => trigger(raw.when, at + ".when"));
      if (when && spaceId !== undefined) {
        const label = when.kind === "act" ? when.label.toLowerCase() : null;
        const key = JSON.stringify([spaceId, label]);
        if (triggers.has(key))
          tell("INVALID_POLICY", at + ".when", "duplicate trigger in this space");
        triggers.add(key);
      }
      const names = new Set<string>();
      const choices = attempt(() =>
        readEach(list(raw.choices, at + ".choices"), (item, j) =>
          readChoice(item, at + ".choices[" + j + "]", names, exits),
        ),
      );
      if (choices && choices.length < 2)
        tell("INVALID_POLICY", at + ".choices", "expected at least two alternatives");
      const fallback = words("fallback");
      const selected = choices?.find((choice) => choice.id === fallback);
      if (choices && fallback !== undefined && (!selected || selected.effect.kind === "go"))
        tell(
          "INVALID_POLICY",
          at + ".fallback",
          "expected a choice that remains possible if exits close",
        );
      const chosen = Object.hasOwn(raw, "model")
        ? attempt(() => model(raw.model, at + ".model"))
        : undefined;
      return {
        id,
        actorId,
        spaceId,
        when,
        choices,
        fallback,
        ...(chosen && { model: chosen }),
      };
    }),
  );
}

export const residentDecisionsDeclaration: VisitorDeclaration<"residentDecisions"> = {
  id: "residentDecisions",
  policy: { residentDecisions: { read: readDecisions } },
};
