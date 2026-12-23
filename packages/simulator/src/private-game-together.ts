import type { ObjectId } from "@clockgrove/contracts";
import type { HelpKind, Possession } from "@clockgrove/kernel";

/** Who helps: another visitor of the game, by guest id, or one of the pack's characters. */
export type Helper = { readonly guestId: string } | { readonly characterId: string };

/** What one visitor may ask of another: a kind of help, or to take a gift. */
export type AskKind = HelpKind | "give";

/** One visitor's open ask of another: nothing happens to the other until they accept. */
export interface Ask {
  readonly by: string;
  readonly to: string;
  readonly help: AskKind;
  readonly objectId?: ObjectId;
  readonly exit?: string;
  /**
   * When the ask was put, unique in its game: one who never found its thing names the ask by
   * `askHandle`, so their yes is to this ask and no other.
   */
  readonly at: number;
}

/** The handle by which one who never found an ask's thing names it in a yes. */
export const askHandle = (ask: Ask) => `ask-${ask.at}`;

/** A thing two bear together: `holder` holds it, `partner` bears half. */
export interface Lift {
  readonly objectId: ObjectId;
  readonly holder: string;
  readonly partner: Helper;
}

/** A thing `by` holds for the visitor `for`, freeing their hands. */
export interface Hold {
  readonly objectId: ObjectId;
  readonly by: Helper;
  readonly for: string;
}

/** A way at `spaceId` that `by` keeps steady for the visitor `for`. */
export interface Steady {
  readonly spaceId: string;
  readonly exit: string;
  readonly by: Helper;
  readonly for: string;
}

/** What a game's people are doing for each other at one turn; part of the turn, so replayed. */
export interface Helping {
  readonly asks: readonly Ask[];
  readonly lifts: readonly Lift[];
  readonly holds: readonly Hold[];
  readonly steadies: readonly Steady[];
}

export const NO_HELP: Helping = { asks: [], lifts: [], holds: [], steadies: [] };

/**
 * Asks and help in force by ids alone: who asks and who helps, the kind, and the thing or way.
 * Both winnability searches key their positions on it, so two people who share a name stay two.
 */
export function helpKey(helping: Helping = NO_HELP) {
  return [
    helping.asks.map(({ by, to, help, objectId, exit }) => [
      by,
      to,
      help,
      objectId ?? null,
      exit ?? null,
    ]),
    helping.lifts,
    helping.holds,
    helping.steadies,
  ];
}

export const isGuest = (helper: Helper, guestId: string) =>
  "guestId" in helper && helper.guestId === guestId;

/** The things `guestId` bears with another, held by either of them. */
export function sharedOf(helping: Helping, guestId: string): ObjectId[] {
  return helping.lifts
    .filter((lift) => lift.holder === guestId || isGuest(lift.partner, guestId))
    .map((lift) => lift.objectId);
}

/** How many ways `helper` keeps steady: each takes one of their hands. */
export function steadying(helping: Helping, helper: Helper): number {
  return helping.steadies.filter(({ by }) =>
    "guestId" in helper
      ? isGuest(by, helper.guestId)
      : "characterId" in by && by.characterId === helper.characterId,
  ).length;
}

/** Whether `objectId` is borne together or held for another: no one else may call it back. */
export const inHelp = (helping: Helping, objectId: string) =>
  helping.lifts.some((lift) => lift.objectId === objectId) ||
  helping.holds.some((hold) => hold.objectId === objectId);

/** Whether `helper` holds `objectId` as an inventory root. */
export function holds(possessions: readonly Possession[], helper: Helper, objectId: string) {
  return possessions.some(
    ({ objectId: id, holder }) =>
      id === objectId &&
      ("guestId" in helper
        ? holder.kind === "persona" && holder.personaId === helper.guestId
        : holder.kind === "character" && holder.objectId === helper.characterId),
  );
}

/**
 * Keep only what still holds once a turn is taken: an ask while both stand together, and a gift
 * while its giver still holds the thing; a lift while
 * its holder still holds the thing and both stand together; a hold while the helper holds the
 * thing and the one it is for is in the game; a steadied way while its helper stands at it.
 */
export function settle(
  helping: Helping,
  places: ReadonlyMap<string, string>,
  possessions: readonly Possession[],
  characterPlace: (id: string) => string | undefined,
): Helping {
  const at = (helper: Helper) =>
    "guestId" in helper ? places.get(helper.guestId) : characterPlace(helper.characterId);
  const together = (guestId: string, other: Helper) => {
    const here = places.get(guestId);
    return here !== undefined && here === at(other);
  };
  return {
    asks: helping.asks.filter(
      (ask) =>
        together(ask.by, { guestId: ask.to }) &&
        (ask.help !== "give" || holds(possessions, { guestId: ask.by }, ask.objectId!)),
    ),
    lifts: helping.lifts.filter(
      (lift) =>
        holds(possessions, { guestId: lift.holder }, lift.objectId) &&
        together(lift.holder, lift.partner),
    ),
    holds: helping.holds.filter(
      (hold) => holds(possessions, hold.by, hold.objectId) && places.has(hold.for),
    ),
    steadies: helping.steadies.filter(
      (steady) => at(steady.by) === steady.spaceId && places.has(steady.for),
    ),
  };
}

/** Everything `guestId` is part of, removed: their ask, and asks, lifts, holds and ways with them. */
export function without(helping: Helping, guestId: string): Helping {
  return {
    asks: helping.asks.filter((ask) => ask.by !== guestId && ask.to !== guestId),
    lifts: helping.lifts.filter(
      (lift) => lift.holder !== guestId && !isGuest(lift.partner, guestId),
    ),
    holds: helping.holds.filter((hold) => hold.for !== guestId && !isGuest(hold.by, guestId)),
    steadies: helping.steadies.filter(
      (steady) => steady.for !== guestId && !isGuest(steady.by, guestId),
    ),
  };
}
