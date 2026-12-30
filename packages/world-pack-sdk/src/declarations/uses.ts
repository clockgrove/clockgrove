import { GAME_ACT_ALIASES, MAX_GAME_CONDITIONS, type NamedUse } from "@clockgrove/domain";
import type { EntityReading, PolicyReading, VisitorDeclaration } from "../declaration.js";
import { fail, readAll, readEach, unreadIn } from "../errors.js";
import { uses } from "../game/acts.js";
import { actionList, flag, list, spokenLine, unique } from "../validation/policy-fields.js";
import { exact, nonNegativeInteger } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    uses: {
      policy: "uses";
      entity:
        | "heldToolUses"
        | "targetUses"
        | "toolUses"
        | "protected"
        | "irreversible"
        | "irreversibleUses"
        | "visitorUses";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly uses?: readonly NamedUse[];
  }
  interface VisitorEntity {
    readonly toolUses?: readonly ObjectUse[];
    readonly heldToolUses?: readonly ObjectUse[];
    readonly targetUses?: readonly ObjectUse[];
    readonly visitorUses?: readonly ObjectUse[];
    readonly protected?: boolean;
    readonly irreversible?: boolean;
    readonly irreversibleUses?: readonly ObjectUse[];
  }
}

type ObjectUse = (typeof uses)[number];

const ofTarget = (value: unknown, at: string, { entity }: EntityReading) =>
  actionList(value, at, unreadIn(entity).has("targetUses") ? uses : (entity.targetUses ?? []));

const builtIn = new Set([
  ...uses,
  "use",
  "tear",
  "shove",
  "hit",
  "mend",
  "show",
  "feed",
  "lead",
  "unlead",
  "bind",
  "wait",
  ...GAME_ACT_ALIASES.values(),
]);

function namedUses(
  value: unknown,
  at: string,
  { policy, entityIds, spaceIds, report }: PolicyReading,
) {
  const names = new Set<string>();
  const phrases = new Set<string>();
  const rows = list(value, at);
  // Bound a look's choices by the same limit as a game's list of acts.
  if (rows.length > MAX_GAME_CONDITIONS)
    fail("INVALID_POLICY", at, `expected at most ${MAX_GAME_CONDITIONS} uses`);
  return readAll(report, rows, (entry, i): NamedUse => {
    const path = at + "[" + i + "]";
    const invalid = (field: string, reason: string): never =>
      fail("INVALID_POLICY", path + "." + field, reason);
    const row = exact(
      entry,
      ["name", "before", "after"],
      ["targetId", "spaceId", "tools", "held", "requires", "opens", "takes", "irreversible"],
      path,
      "INVALID_POLICY",
    );
    const name = spokenLine(row.name, path + ".name");
    if (builtIn.has(name.toLowerCase())) invalid("name", name + " clashes with a built-in act");
    if (!/^[a-z][a-z0-9.-]*$/u.test(name)) invalid("name", "expected a lowercase use identifier");
    if (names.has(name)) invalid("name", "duplicate use " + name);
    names.add(name);
    const before = spokenLine(row.before, path + ".before").trim();
    const phrase = before.toLowerCase().replace(/\s+/gu, " ");
    if (phrases.has(phrase)) invalid("before", "two uses have the same player phrase");
    phrases.add(phrase);
    const after = spokenLine(row.after, path + ".after");
    if ((row.targetId === undefined) === (row.spaceId === undefined))
      invalid("targetId", "expected exactly one targetId or spaceId");
    const targetId =
      row.targetId === undefined ? undefined : spokenLine(row.targetId, path + ".targetId");
    const spaceId =
      row.spaceId === undefined ? undefined : spokenLine(row.spaceId, path + ".spaceId");
    if (targetId && !entityIds.has(targetId))
      invalid("targetId", "expected a listed visitor entity");
    if (
      spaceId &&
      (!spaceIds.has(spaceId) ||
        policy.spaces.some((s) => s.id === spaceId && s.denyEntry !== undefined))
    )
      invalid("spaceId", "expected a visitor space that can be entered");
    const seen = new Set<string>();
    const tools =
      row.tools === undefined
        ? undefined
        : readEach(list(row.tools, path + ".tools"), (id, j) => {
            const key = "tools[" + j + "]";
            const tool = unique(id, path + "." + key, seen);
            if (tool === targetId) invalid(key, "a tool must differ from the target");
            if (!entityIds.has(tool)) invalid(key, "expected a listed visitor tool");
            return tool;
          });
    if (tools && !tools.length) invalid("tools", "list a tool or omit tools for bare hands");
    if (row.held !== undefined && !tools) invalid("held", "holding a tool requires tools");
    const requires = (["opened", "closed", "marked"] as const).find(
      (state) => state === row.requires,
    );
    if (row.requires !== undefined && !requires)
      invalid("requires", "expected opened, closed or marked");
    if (spaceId && (requires || row.opens !== undefined || row.takes !== undefined))
      invalid("spaceId", "only a thing can be opened, marked or spent");
    const takes =
      row.takes === undefined
        ? undefined
        : nonNegativeInteger(row.takes, path + ".takes", "INVALID_POLICY");
    if (takes === 0) invalid("takes", "expected a positive number of units");
    if (row.opens && (takes || requires === "opened"))
      invalid("opens", "cannot open an already opened thing or spend it while opening");
    return {
      name,
      before,
      after,
      ...(targetId && { targetId }),
      ...(spaceId && { spaceId }),
      ...(tools && { tools }),
      ...(requires && { requires }),
      ...(takes && { takes }),
      ...(row.opens !== undefined && { opens: flag(row.opens, path + ".opens") }),
      ...(row.held !== undefined && { held: flag(row.held, path + ".held") }),
      ...(row.irreversible !== undefined && {
        irreversible: flag(row.irreversible, path + ".irreversible"),
      }),
    };
  });
}

export const usesDeclaration: VisitorDeclaration<"uses"> = {
  id: "uses",
  policy: { uses: { order: 119, read: namedUses } },
  entity: {
    targetUses: { order: -10, read: (value, at) => actionList(value, at, uses) },
    toolUses: { order: 40, read: (value, at) => actionList(value, at, uses) },
    protected: { read: flag },
    irreversible: { order: 50, read: flag },
    irreversibleUses: { order: 60, read: ofTarget },
    heldToolUses: { read: ofTarget },
    visitorUses: { order: 70, read: ofTarget },
  },
};
