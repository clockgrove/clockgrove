import type { PolicyReading } from "../declaration.js";
import { fail, readEach, readTogether } from "../errors.js";
import { flag, list, unique } from "./policy-fields.js";
import { exact, nonNegativeInteger, type Rec, text } from "./shape.js";

export interface PlaceDangerRules {
  readonly dangers?: readonly {
    readonly spaceId: string;
    readonly warnings: readonly { readonly afterMs: number; readonly text: string }[];
    readonly fatalAfterMs: number;
    readonly residents?: boolean;
  }[];
  readonly setback?: {
    readonly wakeSpaceId: string;
    readonly drop: "all" | readonly string[];
    readonly extinguish: boolean;
    readonly healthCost: number;
  };
}

const code = "INVALID_POLICY";

type Danger = NonNullable<PlaceDangerRules["dangers"]>[number];
type Setback = NonNullable<PlaceDangerRules["setback"]>;

function danger(value: unknown, path: string, spaces: ReadonlySet<string>, seen: Set<string>) {
  return readTogether<Danger>((attempt, report) => {
    const needed = ["spaceId", "warnings", "fatalAfterMs"];
    const row = exact(value, needed, ["residents"], path, code, report);
    const spaceId = attempt(() => unique(row.spaceId, path + ".spaceId", seen));
    if (spaceId !== undefined && !spaces.has(spaceId))
      report(code, path + ".spaceId", "expected a visitor space");
    const fatalAfterMs = attempt(() =>
      nonNegativeInteger(row.fatalAfterMs, path + ".fatalAfterMs", code),
    );
    let previous = -1;
    const warn = (item: unknown, index: number) =>
      readTogether<Danger["warnings"][number]>((attempt, report) => {
        const at = `${path}.warnings[${index}]`;
        const warning = exact(item, ["afterMs", "text"], [], at, code, report);
        const afterMs = attempt(() => nonNegativeInteger(warning.afterMs, at + ".afterMs", code));
        if (afterMs !== undefined) {
          if (afterMs <= previous || (fatalAfterMs !== undefined && afterMs >= fatalAfterMs))
            report(code, at + ".afterMs", "warnings must increase and precede fatal exposure");
          previous = Math.max(previous, afterMs);
        }
        return { afterMs, text: attempt(() => text(warning.text, at + ".text", code)) };
      });
    const warnings = attempt(() => readEach(list(row.warnings, path + ".warnings"), warn));
    if (warnings?.length === 0) report(code, path + ".warnings", "expected at least one warning");
    const residents = Object.hasOwn(row, "residents")
      ? attempt(() => flag(row.residents, path + ".residents"))
      : undefined;
    return { spaceId, warnings, fatalAfterMs, ...(residents !== undefined && { residents }) };
  });
}

export function readPlaceDangerRules(
  row: Rec,
  path: string,
  reading: PolicyReading,
): PlaceDangerRules {
  const { policy, entityIds, spaceIds } = reading;
  const hasDangers = Object.hasOwn(row, "dangers");
  const hasSetback = Object.hasOwn(row, "setback");
  if (!hasDangers && !hasSetback) return {};
  if (!policy.harm) fail(code, path, "dangers and setbacks require harm");
  return readTogether<PlaceDangerRules>((attempt) => {
    const seen = new Set<string>();
    const dangers = hasDangers
      ? attempt(() =>
          readEach(list(row.dangers, path + ".dangers"), (item, i) =>
            danger(item, `${path}.dangers[${i}]`, spaceIds, seen),
          ),
        )
      : undefined;
    const setback = hasSetback
      ? attempt(() => readSetback(row.setback, path + ".setback", seen, { policy, entityIds }))
      : undefined;
    return { ...(dangers && { dangers }), ...(setback && { setback }) };
  });
}

function readSetback(
  value: unknown,
  at: string,
  dangerous: ReadonlySet<string>,
  { policy, entityIds }: Pick<PolicyReading, "policy" | "entityIds">,
) {
  return readTogether<Setback>((attempt, report) => {
    const needed = ["wakeSpaceId", "drop", "extinguish", "healthCost"];
    const loss = exact(value, needed, [], at, code, report);
    const wakeSpaceId = attempt(() => text(loss.wakeSpaceId, at + ".wakeSpaceId", code));
    if (
      wakeSpaceId !== undefined &&
      (dangerous.has(wakeSpaceId) ||
        !policy.spaces.some((s) => s.id === wakeSpaceId && !s.denyEntry))
    )
      report(code, at + ".wakeSpaceId", "expected an open space without a danger");
    const dropped = new Set<string>();
    const dropOf = () =>
      readEach(list(loss.drop, at + ".drop"), (item, i) => {
        const field = `${at}.drop[${i}]`;
        const id = unique(item, field, dropped);
        if (!entityIds.has(id)) fail(code, field, "expected a visitor entity");
        return id;
      });
    const drop = loss.drop === "all" ? ("all" as const) : attempt(dropOf);
    const healthCost = attempt(() => nonNegativeInteger(loss.healthCost, at + ".healthCost", code));
    // A newly placed body starts with 10000 health and must wake alive.
    if (healthCost !== undefined && healthCost >= 10000)
      report(code, at + ".healthCost", "cost must leave positive health");
    const extinguish = attempt(() => flag(loss.extinguish, at + ".extinguish"));
    return { wakeSpaceId, drop, extinguish, healthCost };
  });
}
