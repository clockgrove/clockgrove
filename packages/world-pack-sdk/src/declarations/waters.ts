import type { VisitorDeclaration } from "../declaration.js";
import {
  fail,
  isFaulty,
  type KnownIds,
  knownIds,
  readAll,
  readEach,
  readTogether,
} from "../errors.js";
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
        return readAll(report, bodies, (item, i) =>
          readTogether<WaterBody>((attempt, tell) => {
            const at = `${path}[${i}]`;
            const row = exact(
              item,
              ["spaceId", "levels", "level", "deepAt", "every", "driver"],
              ["closes"],
              at,
              code,
              tell,
            );
            const number = (key: "level" | "deepAt" | "every") =>
              attempt(() => nonNegativeInteger(row[key], `${at}.${key}`, code));
            const spaceId = attempt(() => unique(row.spaceId, at + ".spaceId", seen));
            const space = spaceId === undefined ? undefined : spaces.get(spaceId);
            if (spaceId !== undefined && !space) tell(code, at + ".spaceId", "unknown space");
            const levels = attempt(() =>
              readEach(list(row.levels, at + ".levels"), (words, j) =>
                text(words, `${at}.levels[${j}]`, code),
              ),
            );
            // Marks that can't be read leave room for any level.
            const marks = levels?.length ?? Infinity;
            if (marks < 2)
              tell(code, at + ".levels", "expected a dry mark and at least one wet mark");
            const level = number("level");
            if (level !== undefined && level >= marks) tell(code, at + ".level", "unknown mark");
            const deepAt = number("deepAt");
            if (deepAt !== undefined && (!deepAt || deepAt >= marks))
              tell(code, at + ".deepAt", "expected a wet mark");
            const every = number("every");
            if (every === 0) tell(code, at + ".every", "expected a positive number of intervals");
            const driver = attempt(() => readDriver(row.driver, at + ".driver", fastenings));
            const body = { spaceId, levels, level, deepAt, every, driver };
            if (!Object.hasOwn(row, "closes")) return body;
            const exits = space && !isFaulty(space) && new Set(space.exits.map(({ name }) => name));
            const named = new Set<string>();
            const readWay = (raw: unknown, j: number) =>
              readTogether<{ exit: string; above: number }>((attempt, tell) => {
                const loc = `${at}.closes[${j}]`;
                const way = exact(raw, ["exit", "above"], [], loc, code, tell);
                const exit = attempt(() => unique(way.exit, loc + ".exit", named));
                if (exit !== undefined && exits && !exits.has(exit))
                  tell(code, loc + ".exit", "unknown exit");
                const above = attempt(() => nonNegativeInteger(way.above, loc + ".above", code));
                if (above !== undefined && above >= marks - 1)
                  tell(code, loc + ".above", "water cannot rise above that mark");
                return { exit, above };
              });
            const closes = attempt(() => readEach(list(row.closes, at + ".closes"), readWay));
            return { ...body, ...(closes && { closes }) };
          }),
        );
      },
    },
  },
};
