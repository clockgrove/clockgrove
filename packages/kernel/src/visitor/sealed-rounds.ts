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

/** A phase as it begins. `idle` says that nobody gave anything in the sealed round before it. */
function opening(phase: Phase, before: GameTurn | undefined, wallTime: WallTime, idle = false) {
  const turn = { phase: phase.id, seats: [] };
  const { round } = before ?? {};
  if (phase.rule !== "sealed")
    return {
      turn: {
        ...turn,
        ...(phase.rule === "together" && waiting(phase, wallTime)),
        ...(round && { round }),
      },
    };
  return {
    turn: {
      ...turn,
      round: (round ?? 0) + 1,
      waits: true as const,
      ...(idle ? { idle: true as const } : waiting(phase, wallTime)),
    },
    news: "opened" as const,
  };
}

/** The phase after `phase`, as it begins. */
export function nextTurn(
  { phases }: Turns,
  phase: Phase,
  before: GameTurn | undefined,
  wallTime: WallTime,
  idle = false,
) {
  return opening(phases[(phases.indexOf(phase) + 1) % phases.length]!, before, wallTime, idle);
}

const hasGiven = (open: OpenGame, who: GamePerson) =>
  open.turn?.seats.some((seat) => samePerson(seat, who)) === true;

/**
 * What follows for a sealed round from an act or a tick: it opens, its reminder falls due, or it
 * closes. The world's own `world.game-deadline` alone settles a closed one (`game-closed`), after
 * which this goes on to the next phase and answers the time the round earned.
 */
export function settleRound(
  game: GameDeclaration,
  open: OpenGame,
  phase: SealedPhase,
  by: GamePerson,
  wallTime: WallTime,
  record: (fact: GameFact) => void,
): number {
  const { turn } = open;
  const turned = (next: { readonly turn: GameTurn; readonly news?: "opened" | "reminder" }) =>
    record({ action: "game-turn", gameId: open.gameId, ...personOf(by), ...next });
  if (!turn?.waits) {
    if (!turn?.closed) {
      turned(opening(phase, turn, wallTime));
      return 0;
    }
    turned(nextTurn(game.turns!, phase, turn, wallTime, turn.seats.length === 0));
    return phase.advance ? phase.lengthMs : 0;
  }
  if (turn.closed) return 0;
  const { remindAt, ...rest } = turn;
  const owing = orderers(game, open, phase).filter((who) => !hasGiven(open, who));
  if (!owing.length) {
    // The deadline is now, so the world's alarm settles it as soon as this act is kept.
    turned({ turn: { ...rest, closed: "everyone", deadline: String(wallTime?.() ?? 0n) } });
    return 0;
  }
  if (turn.deadline === undefined) {
    const begun = !turn.idle || turn.seats.length > 0 ? waiting(phase, wallTime) : {};
    if (begun.deadline) {
      const { idle: _idle, ...going } = turn;
      turned({ turn: { ...going, ...begun } });
    }
    return 0;
  }
  if (wallTime && wallTime() >= BigInt(turn.deadline))
    turned({ turn: { ...rest, closed: "time" } });
  else if (wallTime && remindAt !== undefined && wallTime() >= BigInt(remindAt))
    turned({ turn: rest, news: "reminder" });
  return 0;
}

/** Whether the world's own command settles this round now. */
// package-export
export function roundDue(game: GameDeclaration, open: OpenGame, wallTime: bigint) {
  const { turn } = open;
  const phase = game.turns?.phases.find(({ id }) => id === turn?.phase);
  if (phase?.rule !== "sealed" || !turn?.waits || !turn.round) return undefined;
  const late = turn.deadline !== undefined && wallTime >= BigInt(turn.deadline);
  const by = turn.closed ?? (late ? ("time" as const) : undefined);
  return by && { phase, round: turn.round, by };
}

/**
 * A lot for each player, from the game, the round, the step and everything given in it. Nobody can
 * work one out before the round closes, and the same orders always draw the same.
 */
// package-export
export function roundLot(open: OpenGame, given: readonly SealedGiven[], step: number) {
  const seated = open.players.flatMap((who) => given.filter((one) => samePerson(one, who)));
  const seed = [
    open.gameId,
    open.turn?.round,
    step,
    seated.map(({ principalId, worldMembershipId, personaId, orders, choice }) => [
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
    const claims = votes
      .filter(({ count }) => count === most)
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
export function sealedView(
  game: GameDeclaration,
  open: OpenGame,
  phase: SealedPhase,
  viewer: GamePerson,
) {
  const { turn } = open;
  const asked = orderers(game, open, phase);
  const is = (one: GamePerson) => samePerson(one, viewer);
  const yours = open.sealed?.find(is);
  return {
    ...phase,
    round: turn?.round ?? 1,
    ...(turn?.deadline && { deadline: turn.deadline }),
    ...(turn?.closed && { closed: turn.closed }),
    asked: asked.some(is),
    done: hasGiven(open, viewer),
    given: asked.filter((who) => hasGiven(open, who)).length,
    of: asked.length,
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

/** What became of the viewer's latest orders, theirs alone; `undefined` when they gave none yet. */
export function lastRound(open: OpenGame, viewer: GamePerson) {
  const told = open.told?.find((one) => samePerson(one, viewer));
  return (
    told && {
      private: true as const,
      round: told.round,
      closed: told.by,
      outcomes: told.outcomes.map((one) => ({ ...one, says: outcomeText(one) })),
    }
  );
}
