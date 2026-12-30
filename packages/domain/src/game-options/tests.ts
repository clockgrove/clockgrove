import { z } from "zod";
import {
  type GameOption,
  type GamePerson,
  id,
  MAX_GAME_TESTS,
  person,
  personOf,
  samePerson,
} from "../game-option.js";
import type { GameDeclaration, GamesState } from "../games.js";
/** How a test of skill went, as the player's own client says. No other result can be claimed. */
// package-export
export const TRY_RESULTS = ["good", "fair", "poor"] as const;
// package-export
export type TryResult = (typeof TRY_RESULTS)[number];

/** The senses whose requirements cover a find. A referee-only find has no named alternative. */
// package-export
export function discoveryNeedSenses(
  discoverBy: string | undefined,
  actions?: readonly string[],
): readonly string[] {
  if (!discoverBy) return [];
  if (!actions) return [discoverBy];
  const named = actions.filter(
    (action) =>
      action === "listen" || action === "touch" || action === "smell" || action === "taste",
  );
  return named.length || !actions.includes("referee") ? named : [discoverBy];
}

/** A visitor's own act a test of skill can cover, and one they did, in the same words. */
// package-export
export type TestedAct =
  | { readonly kind: "moved"; readonly spaceId: string }
  | { readonly kind: "pickup" | "drop"; readonly objectId: string }
  | { readonly kind: "put" | "take"; readonly objectId: string; readonly containerId: string }
  | { readonly kind: "use"; readonly use: string; readonly targetId: string }
  | { readonly kind: "sensed"; readonly sense: string };

/** What a claimed result may cause: whether the act happens, and the words the player is told. */
// package-export
export interface TryOutcome {
  readonly happens: boolean;
  readonly words: string;
}

/** A test of skill: the act it covers, what the player does, and the range of what a claim causes. */
// package-export
export type GameTest = Readonly<Record<TryResult, TryOutcome>> & {
  readonly id: string;
  readonly act: TestedAct;
  readonly does: string;
  readonly preview?: "words";
};

declare module "../games.js" {
  interface GameDeclaration {
    /** Requirements on the resolved act or on an explicit result of this game's test. */
    readonly needs?: readonly ({
      readonly when:
        | TestedAct
        | { readonly kind: "skill"; readonly test: string; readonly result: TryResult };
      readonly refusal: string;
    } & (
      | { readonly piece: string }
      | { readonly tool: string }
      | { readonly skill: string }
      | { readonly emptyHanded: true }
      | { readonly friend: true }
    ))[];
    /** What its players' clients may settle; only in a game that players start and invite others to. */
    readonly tests?: readonly GameTest[];
  }
  interface GameOptionFacts {
    tests: {
      readonly action: "game-try";
      readonly test: string;
      readonly result: TryResult;
      /** Whether the act took place, as the pack has it for this result. */
      readonly happens: boolean;
      readonly source: "client" | "fair-default";
    };
  }
}
const CODE = "INVALID_POLICY";
export const option: GameOption = {
  keys: ["needs", "tests"],
  reader({ uses, isRecord, record, space, thing, oneOf, fail, told, text, each, distinct }) {
    function testedAct(input: unknown, at: string, need = false): TestedAct {
      const kind = isRecord(input) ? input.kind : undefined;
      const fields = (...needed: string[]) => record(input, at, ["kind", ...needed]);
      switch (kind) {
        case "moved":
          return { kind, spaceId: space(fields("spaceId").spaceId, `${at}.spaceId`) };
        case "pickup":
        case "drop":
          return { kind, objectId: thing(fields("objectId").objectId, `${at}.objectId`) };
        case "take":
        case "put": {
          if (kind === "take" && !need) return fail(CODE, `${at}.kind`, "expected a testable act");
          const raw = fields("objectId", "containerId");
          return {
            kind,
            objectId: thing(raw.objectId, `${at}.objectId`),
            containerId: thing(raw.containerId, `${at}.containerId`),
          };
        }
        case "use": {
          const raw = fields("use", "targetId");
          const named = need && typeof raw.use === "string" && uses?.get(raw.use);
          if (named) {
            if (raw.targetId !== (named.targetId ?? named.spaceId))
              fail(CODE, at + ".targetId", "expected the declared target of " + named.name);
            return { kind, use: named.name, targetId: named.targetId ?? named.spaceId! };
          }
          return {
            kind,
            use: oneOf(raw.use, `${at}.use`, [
              "strike",
              "open",
              "pry",
              "consume",
              ...(need ? ["hit", "mend", "tear", "feed", "bind", "lead"] : []),
            ]),
            targetId: thing(raw.targetId, `${at}.targetId`),
          };
        }
        case "sensed": {
          const senses = [
            "listen",
            "touch",
            "light",
            "extinguish",
            ...(need ? ["smell", "taste"] : []),
          ] as const;
          return { kind, sense: oneOf(fields("sense").sense, `${at}.sense`, senses) };
        }
        default:
          return fail(CODE, `${at}.kind`, "expected a visitor's own act");
      }
    }

    function test(input: unknown, at: string): GameTest {
      const raw = record(input, at, ["id", "act", "does", ...TRY_RESULTS], ["preview"]);
      const outcome = (result: (typeof TRY_RESULTS)[number]) => {
        const { happens, words } = record(raw[result], `${at}.${result}`, ["happens", "words"]);
        if (typeof happens !== "boolean")
          return fail(CODE, `${at}.${result}.happens`, "expected a boolean");
        return { happens, words: told(words, `${at}.${result}.words`) };
      };
      if (raw.preview !== undefined && raw.preview !== "words")
        fail(CODE, `${at}.preview`, "expected words");
      const fair = outcome("fair");
      // A player whose client runs no test sends the act plainly, which is as good as a fair try.
      if (!fair.happens) fail(CODE, `${at}.fair.happens`, "a fair try must let the act happen");
      return {
        id: text(raw.id, `${at}.id`, CODE),
        ...(raw.preview === "words" && { preview: "words" as const }),
        act: testedAct(raw.act, `${at}.act`),
        does: told(raw.does, `${at}.does`),
        good: outcome("good"),
        fair,
        poor: outcome("poor"),
      };
    }

    return ({ raw, at, pieces, players }, { start }) => {
      const tests =
        raw.tests === undefined ? undefined : each(raw.tests, `${at}.tests`, MAX_GAME_TESTS, test);
      if (tests) {
        // Only then did everyone in the game start it or come by a player's invitation.
        if (start.on !== "players")
          fail(CODE, `${at}.tests`, "expected a game that players start and invite others to");
        distinct(
          tests.map(({ id }) => id),
          `${at}.tests`,
        );
        distinct(
          tests.map(({ act }) => JSON.stringify(act)),
          `${at}.tests`,
        );
      }

      const options = tests ? { tests } : {};
      if (raw.needs === undefined) return options;
      const available = pieces(text(raw.id, `${at}.id`, CODE));
      const needs = each(raw.needs, `${at}.needs`, MAX_GAME_TESTS, (entry, path) => {
        const fields = ["piece", "tool", "skill", "emptyHanded", "friend"] as const;
        const need = record(entry, path, ["when", "refusal"], [...fields]);
        const present = fields.filter((key) => need[key] !== undefined);
        if (present.length !== 1)
          fail(CODE, `${path}.${present[1] ?? "piece"}`, "expected exactly one requirement");
        function requirement(key: (typeof fields)[number]) {
          const where = `${path}.${key}`;
          switch (key) {
            case "piece": {
              const piece = text(need.piece, where, CODE);
              if (!available.has(piece))
                fail(CODE, where, "expected a piece available to this game");
              return { piece };
            }
            case "tool":
              return { tool: thing(need.tool, where) };
            case "skill":
              return { skill: text(need.skill, where, CODE) };
            case "friend":
              if (players.max < 2) fail(CODE, where, "expected a multiplayer game");
              if (need.friend !== true) fail(CODE, where, "expected true");
              return { friend: true } as const;
            case "emptyHanded":
              if (need.emptyHanded !== true) fail(CODE, where, "expected true");
              return { emptyHanded: true } as const;
          }
        }
        const required = requirement(present[0]!);
        const refusal = told(need.refusal, `${path}.refusal`);
        const where = `${path}.when`;
        if (!isRecord(need.when) || need.when.kind !== "skill")
          return { ...required, refusal, when: testedAct(need.when, where, true) };
        const skill = record(need.when, where, ["kind", "test", "result"]);
        const test = text(skill.test, `${where}.test`, CODE);
        if (!tests?.some((one) => one.id === test))
          fail(CODE, `${where}.test`, "expected a test of this game");
        const result = oneOf(skill.result, `${where}.result`, TRY_RESULTS);
        return { ...required, refusal, when: { kind: "skill", test, result } as const };
      });
      return { ...options, needs };
    };
  },
  facts: [
    {
      schema: z.strictObject({
        action: z.literal("game-try"),
        ...person,
        test: id,
        result: z.enum(TRY_RESULTS),
        happens: z.boolean(),
        source: z.enum(["client", "fair-default"]),
      }),
      // The journal alone keeps the claim. Its consequences are the events beside it.
      apply: ({ games }) => games,
      receipt(fact) {
        if (fact.action !== "game-try") throw new Error("expected a game try");
        const { test, result, happens, source } = fact;
        return { test, result, happens, source };
      },
    },
  ],
};
/** What a player's client says of a try: the game it is part of, and how the test of skill went. */
// package-export
export interface VisitorClaim {
  readonly gameId: string;
  readonly result: string;
}

const no = (code: string, reason: string) => ({ ok: false, code, reason }) as const;

/** Whether two acts are the same one, whatever order their fields are in. */
// package-export
export const sameTestedAct = (one: TestedAct, two: TestedAct) => {
  const [these, those] = [Object.entries(one), new Map(Object.entries(two))];
  return these.length === those.size && these.every(([name, value]) => those.get(name) === value);
};

/**
 * What a claim may cause in the game it names, by one rule in every world. `judged` is the act as the
 * world's rules allow it, asked only of someone who plays a game that takes claims: the claim picks one of
 * the results the pack declared for that act, and never does what the rules refuse.
 */
// package-export
export function decideTry<Refused>(
  declared: readonly GameDeclaration[] | undefined,
  games: GamesState | undefined,
  who: GamePerson,
  { gameId, result: claimed }: VisitorClaim,
  judged: () => { readonly done: TestedAct | undefined } | { readonly refused: Refused },
) {
  const open = games?.open.find((game) => game.gameId === gameId);
  const game = declared?.find(({ id }) => id === open?.game);
  if (!open || !game) return no("unknown-game", "There is no such game being played.");
  if (!open.players.some((player) => player.status === "playing" && samePerson(player, who)))
    return no("not-playing", "You are not playing this game.");
  const untested = no("no-skill-test", "No test of skill covers this act.");
  // Whoever is in a game that players start began it or was invited to it.
  if (!game.tests?.length || game.start.on !== "players") return untested;
  if (open.since === undefined) return no("not-begun", "This game has not begun.");
  const result = TRY_RESULTS.find((known) => known === claimed);
  if (!result)
    return no("unknown-skill-result", "A test of skill went good, fair or poor, and no other way.");
  const act = judged();
  if ("refused" in act) return { ok: false, refused: act.refused } as const;
  const { done } = act;
  const test: GameTest | undefined = done && game.tests.find((one) => sameTestedAct(one.act, done));
  if (!test) return untested;
  const { happens, words } = test[result];
  return {
    ok: true,
    words,
    fact: {
      action: "game-try",
      ...personOf(who),
      gameId,
      test: test.id,
      result,
      happens,
      source: "client",
    },
  } as const;
}
