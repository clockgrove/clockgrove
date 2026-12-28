import {
  type GameDeclaration,
  type GameFact,
  type GamePerson,
  type GameTurn,
  type OpenGame,
  orderers,
  outcomeText,
  personOf,
  type RoundChosen,
  type RoundClash,
  type RoundOutcome,
  type SealedGiven,
  samePerson,
  sha256Hex,
} from "@clockgrove/domain";

type Turns = NonNullable<GameDeclaration["turns"]>;
type Phase = Turns["phases"][number];
// package-export
export type SealedPhase = Extract<Phase, { readonly rule: "sealed" }>;
type WallTime = (() => bigint) | undefined;

/** The wall times of a phase that begins its waiting now. */
const waiting = (
  { deadlineMs, ...phase }: { readonly deadlineMs?: number; readonly remindMs?: number },
  wallTime: WallTime,
): Pick<GameTurn, "deadline" | "remindAt"> =>
  deadlineMs && wallTime
    ? {
        deadline: String(wallTime() + BigInt(deadlineMs)),
        ...(phase.remindMs && { remindAt: String(wallTime() + BigInt(phase.remindMs)) }),
      }
    : {};

const seatOf = (who: GamePerson): GameTurn["seats"][number] => ({
  ...personOf(who),
  acts: 0,
  spentMs: 0,
  done: false,
});

/** A sealed round as it opens. */
export function openRound(
  game: GameDeclaration,
  open: OpenGame,
  phase: SealedPhase,
  wallTime: WallTime,
) {
  return {
    turn: {
      phase: phase.id,
      seats: orderers(game, open, phase).map(seatOf),
      round: (open.turn?.round ?? 0) + 1,
      waits: true as const,
      ...waiting(phase, wallTime),
    },
    news: "opened" as const,
  };
}

const isLate = ({ deadline }: GameTurn, wallTime: bigint) =>
  deadline !== undefined && wallTime >= BigInt(deadline);

/** Closes a round whose time is up, before anyone who leaves with the same act is let out of it. */
export function closeLateRound(
  open: OpenGame,
  wallTime: WallTime,
  record: (fact: GameFact) => void,
): void {
  const { turn } = open;
  const by = open.players.find(({ status }) => status === "playing");
  if (!by || !turn?.waits || turn.closed || !wallTime || !isLate(turn, wallTime())) return;
  const { remindAt: _remind, ...rest } = turn;
  record({
    action: "game-turn",
    gameId: open.gameId,
    ...personOf(by),
    turn: { ...rest, closed: "time" },
  });
}

/**
 * What follows for a sealed round from an act or a tick: it opens, asks someone more, its reminder
 * falls due, or everyone has given theirs and it closes (`closeLateRound` closes it on time). The
 * world's own `world.game-deadline` alone settles a closed one (`game-closed`), after which
 * `settleTurn` goes on to the next phase.
 */
export function settleRound(
  game: GameDeclaration,
  open: OpenGame,
  phase: SealedPhase,
  by: GamePerson,
  wallTime: WallTime,
  record: (fact: GameFact) => void,
): void {
  const { turn } = open;
  const turned = (
    next: Pick<Extract<GameFact, { readonly action: "game-turn" }>, "turn" | "news" | "to">,
  ) => record({ action: "game-turn", gameId: open.gameId, ...personOf(by), ...next });
  if (!turn?.waits) {
    turned(openRound(game, open, phase, wallTime));
    return;
  }
  if (turn.closed) return;
  // Someone who joined, or who leads now that another has left: the round is their turn too.
  const asked = orderers(game, open, phase);
  const seated = (who: GamePerson) => turn.seats.find((seat) => samePerson(seat, who));
  const to = asked.filter((who) => !seated(who)).map(personOf);
  // In the order they joined, so a new leader may come before others the round has asked already.
  const seats = asked.map((who) => seated(who) ?? seatOf(who));
  const { remindAt, ...rest } = turn;
  if (seats.every(({ done }) => done)) {
    // The deadline is now, so the world's alarm settles it as soon as this act is kept.
    turned({ turn: { ...rest, closed: "everyone", deadline: String(wallTime?.() ?? 0n) } });
    return;
  }
  if (wallTime && remindAt !== undefined && wallTime() >= BigInt(remindAt)) {
    turned({ turn: { ...rest, seats }, news: "reminder" });
    return;
  }
  // Its time begins once the world runs and somebody is there to give anything.
  const begun = turn.deadline === undefined ? waiting(phase, wallTime) : {};
  if (to.length || begun.deadline)
    turned({
      turn: { ...turn, seats, ...begun },
      ...(to.length && { news: "asked" as const, to }),
    });
}

/** Whether the world's own command settles this round now. */
// package-export
export function roundDue(game: GameDeclaration, open: OpenGame, wallTime: bigint) {
  const { turn } = open;
  const phase = game.turns?.phases.find(({ id }) => id === turn?.phase);
  if (phase?.rule !== "sealed" || !turn?.waits || !turn.round) return undefined;
  const by = turn.closed ?? (isLate(turn, wallTime) ? ("time" as const) : undefined);
  return by && { phase, round: turn.round, by };
}

/**
 * A lot for each player, from the game, the round, the step and everything given in it. Nobody can
 * work one out before the round closes, and the same orders always draw the same. `given` is in the
 * order its players joined.
 */
// package-export
export function roundLot(open: OpenGame, given: readonly SealedGiven[], step: number) {
  const seed = [
    open.gameId,
    open.turn?.round,
    step,
    given.map(({ principalId, worldMembershipId, personaId, orders, choice }) => [
      principalId,
      worldMembershipId,
      personaId,
      orders?.map(({ type, payload }) => [type, payload]) ?? null,
      choice ?? null,
    ]),
  ];
  const lot = (of: readonly unknown[]) =>
    sha256Hex(new TextEncoder().encode(JSON.stringify([seed, of])));
  return {
    of: ({ principalId, worldMembershipId, personaId }: GamePerson) =>
      lot([principalId, worldMembershipId, personaId]),
    ofOption: (option: string) => lot([option]),
  };
}

/**
 * Which of `claims`, given in the order their players joined, cannot have their way: two that claim
 * one thing clash. `lot` orders the claims where a lot decides.
 */
// package-export
export function clashed<Claim extends { readonly things: ReadonlySet<string> }>(
  claims: readonly Claim[],
  rule: RoundClash,
  lot: (claim: Claim) => string,
): ReadonlySet<Claim> {
  const meets = (one: Claim, two: Claim) =>
    one !== two && [...one.things].some((thing) => two.things.has(thing));
  if (rule === "all") return new Set();
  if (rule === "none")
    return new Set(claims.filter((one) => claims.some((other) => meets(one, other))));
  const won: Claim[] = [];
  const order =
    rule === "first"
      ? claims
      : claims
          .map((claim) => ({ claim, at: lot(claim) }))
          .sort((one, two) => (one.at < two.at ? -1 : 1))
          .map(({ claim }) => claim);
  for (const claim of order) if (!won.some((one) => meets(claim, one))) won.push(claim);
  return new Set(claims.filter((claim) => !won.includes(claim)));
}

interface Settled {
  readonly chosen: RoundChosen;
  readonly outcomes: readonly { readonly who: GamePerson; readonly outcome: RoundOutcome }[];
}

/** What a vote, a bid or a pick comes to. `given` is in the order its players joined. */
// package-export
export function settleChoice(
  { id, choose, conflicts }: SealedPhase,
  round: number,
  given: readonly SealedGiven[],
  lot: ReturnType<typeof roundLot>,
): Settled {
  const chose = given.flatMap(({ choice, ...who }) =>
    choice === undefined ? [] : [{ who: personOf(who), choice }],
  );
  const settled = (
    results: RoundChosen["results"],
    outcome: (one: (typeof chose)[number]) => Omit<RoundOutcome, "kind">,
  ): Settled => ({
    chosen: { phase: id, round, results },
    outcomes: chose.map((one) => ({
      who: one.who,
      outcome: { kind: choose!.by, ...outcome(one) },
    })),
  });
  if (!choose || !chose.length) return settled([], () => ({ result: "none" }));
  if (choose.by === "bid") {
    const most = Math.max(...chose.map(({ choice }) => Number(choice)));
    const claims = chose
      .filter(({ choice }) => Number(choice) === most)
      .map((one) => ({ ...one, things: new Set(["bid"]) }));
    const lost = clashed(claims, conflicts, ({ who }) => lot.of(who));
    const won = claims.find((one) => !lost.has(one));
    return settled(won ? [{ by: won.who, amount: most }] : [], ({ who, choice }) => {
      if (won && samePerson(won.who, who)) return { result: "done", why: `${choice} won.` };
      return Number(choice) === most
        ? { result: "clashed", why: "another player bid as much." }
        : { result: "refused", why: "another bid was higher." };
    });
  }
  const { options } = choose;
  const nameOf = (option: string) => options.find((one) => one.id === option)!.name;
  if (choose.by === "vote") {
    const votes = options.map((option) => ({
      ...option,
      count: chose.filter(({ choice }) => choice === option.id).length,
    }));
    const most = Math.max(...votes.map(({ count }) => count));
    // Among options that tie, the first is the one chosen by whoever joined first of their voters.
    const firstVote = (option: string) => chose.findIndex(({ choice }) => choice === option);
    const claims = votes
      .filter(({ count }) => count === most)
      .sort((one, two) => firstVote(one.id) - firstVote(two.id))
      .map((one) => ({ ...one, things: new Set(["vote"]) }));
    const lost = clashed(claims, conflicts, (one) => lot.ofOption(one.id));
    const won = claims.find((one) => !lost.has(one));
    return settled(won ? [{ option: won.id, name: won.name }] : [], () =>
      won
        ? { result: "done", why: `${won.name} was chosen.` }
        : { result: "clashed", why: "the vote was tied." },
    );
  }
  const claims = chose.map((one) => ({ ...one, things: new Set([one.choice]) }));
  const lost = clashed(claims, conflicts, ({ who }) => lot.of(who));
  return settled(
    claims
      .filter((one) => !lost.has(one))
      .map(({ who, choice }) => ({ option: choice, name: nameOf(choice), by: who })),
    ({ who, choice }) =>
      [...lost].some((one) => samePerson(one.who, who))
        ? { result: "clashed", why: `another player picked ${nameOf(choice)} too.` }
        : { result: "done", why: `${nameOf(choice)} is yours.` },
  );
}

/** A sealed round as one player reads it: how many have given theirs, never who, and their own. */
export function sealedView(open: OpenGame, phase: SealedPhase, viewer: GamePerson) {
  const { turn } = open;
  const seats = turn?.seats ?? [];
  const is = (one: GamePerson) => samePerson(one, viewer);
  const yours = open.sealed?.find(is);
  return {
    ...phase,
    round: turn?.round ?? 1,
    ...(turn?.deadline && { deadline: turn.deadline }),
    ...(turn?.closed && { closed: turn.closed }),
    asked: seats.some(is),
    done: seats.some((seat) => seat.done && is(seat)),
    given: seats.filter(({ done }) => done).length,
    of: seats.length,
    ...(yours && {
      yours: {
        private: true as const,
        ...(yours.orders && {
          orders: yours.orders.map(({ type, payload }) => ({
            type,
            payload: JSON.parse(payload) as Readonly<Record<string, unknown>>,
          })),
        }),
        ...(yours.choice !== undefined && { choice: yours.choice }),
      },
    }),
  };
}

/** What became of the viewer's latest round, including one they played without orders. */
export function lastRound(open: Pick<OpenGame, "told">, viewer: GamePerson) {
  const told = open.told?.find((one) => samePerson(one, viewer));
  return (
    told && {
      private: true as const,
      round: told.round,
      closed: told.by,
      participation: told.participation,
      outcomes: told.outcomes.map((one) => ({ ...one, says: outcomeText(one) })),
    }
  );
}
