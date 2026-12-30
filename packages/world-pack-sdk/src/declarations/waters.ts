import type { VisitorDeclaration } from "../declaration.js";
import { fail, isFaulty, type KnownIds, knownIds, readAll } from "../errors.js";
import { list, unique } from "../validation/policy-fields.js";
import { exact, nonNegativeInteger, text } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    waters: { policy: "waters" };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly waters?: readonly WaterBody[];
  }
}

type Driver = "rise" | "fall" | "rain" | { readonly fasteningId: string };

interface WaterBody {
  readonly spaceId: string;
  readonly levels: readonly string[];
  readonly level: number;
  readonly deepAt: number;
  readonly every: number;
  readonly driver: Driver;
  readonly closes?: readonly { readonly exit: string; readonly above: number }[];
}

const code = "INVALID_POLICY";

function readDriver(value: unknown, path: string, fastenings: KnownIds): Driver {
  if (value === "rise" || value === "fall" || value === "rain") return value;
  const row = exact(value, ["fasteningId"], [], path, code);
  const fasteningId = text(row.fasteningId, path + ".fasteningId", code);
  if (!fastenings.has(fasteningId)) fail(code, path + ".fasteningId", "unknown living fastening");
  return { fasteningId };
}

export const watersDeclaration: VisitorDeclaration<"waters"> = {
  id: "waters",
  policy: {
    waters: {
      read(value, path, { policy, report }) {
        const spaces = new Map(policy.spaces.map((space) => [space.id, space]));
        const fastenings = knownIds(policy, "fastenings", policy.fastenings);
        const seen = new Set<string>();
        const bodies = list(value, path);
        if (!bodies.length) fail(code, path, "expected at least one body of water");
        return readAll(report, bodies, (item, i) => {
          const at = `${path}[${i}]`;
          const row = exact(
            item,
            ["spaceId", "levels", "level", "deepAt", "every", "driver"],
            ["closes"],
            at,
            code,
          );
          const spaceId = unique(row.spaceId, at + ".spaceId", seen);
          const space = spaces.get(spaceId);
          if (!space) fail(code, at + ".spaceId", "unknown space");
          const levels = list(row.levels, at + ".levels").map((words, j) =>
            text(words, `${at}.levels[${j}]`, code),
          );
          if (levels.length < 2)
            fail(code, at + ".levels", "expected a dry mark and at least one wet mark");
          const level = nonNegativeInteger(row.level, at + ".level", code);
          if (level >= levels.length) fail(code, at + ".level", "unknown mark");
          const deepAt = nonNegativeInteger(row.deepAt, at + ".deepAt", code);
          if (!deepAt || deepAt >= levels.length) fail(code, at + ".deepAt", "expected a wet mark");
          const every = nonNegativeInteger(row.every, at + ".every", code);
          if (!every) fail(code, at + ".every", "expected a positive number of intervals");
          const driver = readDriver(row.driver, at + ".driver", fastenings);
          const body = { spaceId, levels, level, deepAt, every, driver };
          if (!Object.hasOwn(row, "closes")) return body;
          const exits = new Set(space.exits.map((exit) => exit.name));
          const named = new Set<string>();
          const closes = list(row.closes, at + ".closes").map((raw, j) => {
            const loc = `${at}.closes[${j}]`;
            const way = exact(raw, ["exit", "above"], [], loc, code);
            const exit = unique(way.exit, loc + ".exit", named);
            if (!exits.has(exit) && !isFaulty(space)) fail(code, loc + ".exit", "unknown exit");
            const above = nonNegativeInteger(way.above, loc + ".above", code);
            if (above >= levels.length - 1)
              fail(code, loc + ".above", "water cannot rise above that mark");
            return { exit, above };
          });
          return { ...body, closes };
        });
      },
    },
  },
};
