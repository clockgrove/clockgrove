import {
  type GameDeclaration,
  type GamePerson,
  type GamesState,
  type GameTest,
  personOf,
  samePerson,
  type TestedAct,
  TRY_RESULTS,
} from "@clockgrove/domain";
import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    trying: true;
  }
}

/** What a player's client says of a try: the game it is part of, and how the test of skill went. */
export interface VisitorClaim {
  readonly gameId: string;
  readonly result: string;
}

const no = (code: string, reason: string) => ({ ok: false, code, reason }) as const;

/** Whether two acts are the same one, whatever order their fields are in. */
const sameAct = (one: TestedAct, two: TestedAct) => {
  const [these, those] = [Object.entries(one), new Map(Object.entries(two))];
  return these.length === those.size && these.every(([name, value]) => those.get(name) === value);
};

/**
 * What a claim may cause in the game it names, by one rule in every world. `judged` is the act as the
 * world's rules allow it, asked only of someone who plays a game that takes claims: the claim picks one of
 * the results the pack declared for that act, and never does what the rules refuse.
 */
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
  const test: GameTest | undefined = done && game.tests.find((one) => sameAct(one.act, done));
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

/** A try takes as long as the act it carries. */
export const tryingFamily: VisitorFamily<"trying"> = { id: "trying", lengths: {} };
