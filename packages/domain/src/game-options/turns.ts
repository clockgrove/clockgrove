// game-order: after space
import {
  type GameInput,
  type GameOption,
  MAX_GAME_CONDITIONS,
  MAX_GAME_ENDINGS,
} from "../game-option.js";

type TurnEnd = { readonly count: number } | { readonly act: string };
type Phase = { readonly id: string } & (
  | { readonly rule: "free"; readonly end?: TurnEnd }
  | { readonly rule: "ordered"; readonly end: TurnEnd }
  | {
      readonly rule: "together";
      readonly lengthMs: number;
      readonly waitFor: "everyone" | "present";
      readonly deadlineMs?: number;
      readonly advance: boolean;
      readonly end?: TurnEnd;
    }
);

declare module "../games.js" {
  interface GameDeclaration {
    readonly turns?: {
      readonly acts: readonly string[];
      readonly pieces: readonly string[];
      readonly leaveOnExit: boolean;
      readonly phases: readonly Phase[];
    };
  }
}

const CODE = "INVALID_POLICY";
// One round can earn at most the longest visitor wait, a day of world work.
const DAY_MS = 86_400_000;

function readPhases(input: GameInput, value: unknown, acts: readonly string[]) {
  const { at, each, record, oneOf, isRecord, told, whole, distinct, fail } = input;
  const path = `${at}.turns.phases`;
  function ending(raw: unknown, field: string): TurnEnd {
    if (isRecord(raw) && Object.hasOwn(raw, "act")) {
      const { act } = record(raw, field, ["act"]);
      return { act: oneOf(act, `${field}.act`, acts) };
    }
    const { count } = record(raw, field, ["count"]);
    return { count: whole(count, `${field}.count`, 1) };
  }
  const phases = each(value, path, MAX_GAME_ENDINGS, (raw, field): Phase => {
    const rule = oneOf(isRecord(raw) ? raw.rule : undefined, `${field}.rule`, [
      "free",
      "ordered",
      "together",
    ]);
    const common = ["id", "rule"];
    if (rule === "ordered") {
      const row = record(raw, field, [...common, "end"]);
      return { id: told(row.id, `${field}.id`), rule, end: ending(row.end, `${field}.end`) };
    }
    const row =
      rule === "free"
        ? record(raw, field, common, ["end"])
        : record(raw, field, [...common, "lengthMs", "waitFor", "advance"], ["deadlineMs", "end"]);
    const base = {
      id: told(row.id, `${field}.id`),
      ...(row.end !== undefined && { end: ending(row.end, `${field}.end`) }),
    };
    if (rule === "free") return { ...base, rule };
    if (typeof row.advance !== "boolean")
      return fail(CODE, `${field}.advance`, "expected a boolean");
    return {
      ...base,
      rule,
      lengthMs: whole(row.lengthMs, `${field}.lengthMs`, 1, DAY_MS),
      waitFor: oneOf(row.waitFor, `${field}.waitFor`, ["everyone", "present"]),
      advance: row.advance,
      ...(row.deadlineMs !== undefined && {
        deadlineMs: whole(row.deadlineMs, `${field}.deadlineMs`, 1),
      }),
    };
  });
  distinct(
    phases.map(({ id }) => id),
    path,
  );
  phases.forEach((phase, i) => {
    if (phases.length > 1 && phase.rule === "free" && !phase.end)
      fail(CODE, `${path}[${i}].end`, "expected an end to reach the next phase");
  });
  return phases;
}

export const option: GameOption = {
  keys: ["turns"],
  reader() {
    const allocated = new Set<string>();
    return (input, game) => {
      const { raw, at, record, each, distinct, told, thing, pieces, fail } = input;
      if (raw.turns === undefined) return {};
      const path = `${at}.turns`;
      const row = record(raw.turns, path, ["acts", "pieces", "leaveOnExit", "phases"]);
      if (typeof row.leaveOnExit !== "boolean")
        return fail(CODE, `${path}.leaveOnExit`, "expected a boolean");
      if (row.leaveOnExit && raw.space === undefined)
        fail(CODE, `${at}.space`, "expected a place to leave");
      if (game.atOnce !== 1)
        fail(CODE, `${at}.atOnce`, "only one game may control the same pieces");
      const acts = each(row.acts, `${path}.acts`, MAX_GAME_CONDITIONS, told);
      distinct(acts, `${path}.acts`);
      const dealt = pieces(input.text(raw.id, `${at}.id`, CODE));
      const owned = each(row.pieces, `${path}.pieces`, MAX_GAME_CONDITIONS, (value, field) => {
        const id = typeof value === "string" && dealt.has(value) ? value : thing(value, field);
        if (allocated.has(id)) fail(CODE, field, "already controlled by a game");
        allocated.add(id);
        return id;
      });
      const phases = readPhases(input, row.phases, acts);
      return { turns: { acts, pieces: owned, leaveOnExit: row.leaveOnExit, phases } };
    };
  },
};
