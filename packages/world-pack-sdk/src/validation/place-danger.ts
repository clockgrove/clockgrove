import type { PolicyReading } from "../declaration.js";
import { fail } from "../errors.js";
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

function danger(value: unknown, path: string, spaces: ReadonlySet<string>, seen: Set<string>) {
  const row = exact(value, ["spaceId", "warnings", "fatalAfterMs"], ["residents"], path, code);
  const spaceId = unique(row.spaceId, path + ".spaceId", seen);
  if (!spaces.has(spaceId)) fail(code, path + ".spaceId", "expected a visitor space");
  const fatalAfterMs = nonNegativeInteger(row.fatalAfterMs, path + ".fatalAfterMs", code);
  let previous = -1;
  const warnings = list(row.warnings, path + ".warnings").map((item, index) => {
    const at = `${path}.warnings[${index}]`;
    const warning = exact(item, ["afterMs", "text"], [], at, code);
    const afterMs = nonNegativeInteger(warning.afterMs, at + ".afterMs", code);
    if (afterMs <= previous || afterMs >= fatalAfterMs)
      fail(code, at + ".afterMs", "warnings must increase and precede fatal exposure");
    previous = afterMs;
    return { afterMs, text: text(warning.text, at + ".text", code) };
  });
  if (!warnings.length) fail(code, path + ".warnings", "expected at least one warning");
  return {
    spaceId,
    warnings,
    fatalAfterMs,
    ...(Object.hasOwn(row, "residents") && { residents: flag(row.residents, path + ".residents") }),
  };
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
  if (!policy.game?.harm) fail(code, path, "dangers and setbacks require game.harm");
  const seen = new Set<string>();
  const rules = hasDangers
    ? {
        dangers: list(row.dangers, path + ".dangers").map((item, i) =>
          danger(item, `${path}.dangers[${i}]`, spaceIds, seen),
        ),
      }
    : {};
  if (!hasSetback) return rules;

  const at = path + ".setback";
  const loss = exact(
    row.setback,
    ["wakeSpaceId", "drop", "extinguish", "healthCost"],
    [],
    at,
    code,
  );
  const wakeSpaceId = text(loss.wakeSpaceId, at + ".wakeSpaceId", code);
  if (seen.has(wakeSpaceId) || !policy.spaces.some((s) => s.id === wakeSpaceId && !s.denyEntry))
    fail(code, at + ".wakeSpaceId", "expected an open space without a danger");
  const dropped = new Set<string>();
  const drop =
    loss.drop === "all"
      ? "all"
      : list(loss.drop, at + ".drop").map((item, i) => {
          const field = `${at}.drop[${i}]`;
          const id = unique(item, field, dropped);
          if (!entityIds.has(id)) fail(code, field, "expected a visitor entity");
          return id;
        });
  const healthCost = nonNegativeInteger(loss.healthCost, at + ".healthCost", code);
  // A newly placed body starts with 10000 health and must wake alive.
  if (healthCost >= 10000) fail(code, at + ".healthCost", "cost must leave positive health");
  const extinguish = flag(loss.extinguish, at + ".extinguish");
  return { ...rules, setback: { wakeSpaceId, drop, extinguish, healthCost } };
}
