import { fail } from "../../errors.js";
import { exact, isRecord, nonNegativeInteger, text } from "../../validation/shape.js";
import { code, list, reference } from "../parsing.js";
import type { GameSubject } from "../subject.js";
import { pointIds } from "./points.js";

type GameHints = {
  readonly cost?: number;
  readonly offReason?: string;
  readonly unseen?: string;
} & (
  | { readonly policy: "off" | "walkthrough" }
  | {
      readonly policy: "authored";
      readonly points: readonly {
        readonly point: string;
        readonly nudge: string;
        readonly pointer: string;
        readonly answer: string;
      }[];
    }
);

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly hints?: GameHints;
  }
}

function parseHints(value: unknown, path: string, ids: ReadonlySet<string>): GameHints {
  const authored = isRecord(value) && value.policy === "authored";
  const raw = exact(
    value,
    authored ? ["policy", "points"] : ["policy"],
    ["cost", "offReason", "unseen"],
    path,
    code,
  );
  const options = {
    ...(Object.hasOwn(raw, "cost") && { cost: nonNegativeInteger(raw.cost, `${path}.cost`, code) }),
    ...(Object.hasOwn(raw, "offReason") && {
      offReason: text(raw.offReason, `${path}.offReason`, code),
    }),
    ...(Object.hasOwn(raw, "unseen") && { unseen: text(raw.unseen, `${path}.unseen`, code) }),
  };
  const { policy } = raw;
  if (policy === "off" || policy === "walkthrough") return { policy, ...options };
  if (policy !== "authored") fail(code, `${path}.policy`, "unknown hint policy");
  const seen = new Set<string>();
  const points = list(raw.points, `${path}.points`).map((entry, i) => {
    const at = `${path}.points[${i}]`;
    const hint = exact(entry, ["point", "nudge", "pointer", "answer"], [], at, code);
    const point = reference(hint.point, `${at}.point`, ids);
    if (seen.has(point)) fail(code, `${at}.point`, "duplicate hint point");
    seen.add(point);
    return {
      point,
      nudge: text(hint.nudge, `${at}.nudge`, code),
      pointer: text(hint.pointer, `${at}.pointer`, code),
      answer: text(hint.answer, `${at}.answer`, code),
    };
  });
  if (!points.length) fail(code, `${path}.points`, "expected at least one hint");
  return { policy, points, ...options };
}

export const hints: GameSubject<"hints"> = {
  order: 90,
  parse: (value, path, game) => parseHints(value, path, pointIds(game)),
};
