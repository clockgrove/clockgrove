import {
  amountKind,
  isTradeAmount,
  personaHolder,
  sameHolder,
  type TradeLapsedPayload,
  type TradeSide,
  type WorldBehaviorPolicy,
} from "@clockgrove/domain";

/** One side of an offer as this visitor may know it: how much of what, or which thing. */
export function tradeSideWords(
  side: TradeSide,
  policy: Pick<WorldBehaviorPolicy, "amounts"> | undefined,
  nameOf: (objectId: string) => string | undefined,
): string {
  if (!isTradeAmount(side)) return nameOf(side.objectId) ?? "something";
  const { kind, quantity } = side;
  const unit = policy && amountKind(policy, kind);
  return `${quantity} ${unit === undefined ? kind : quantity === 1 ? unit.one : unit.many}`;
}

/** What a visitor is told of an offer that ended unanswered: a line only if they were party to it. */
export function describeTradeLapse(
  { from, to, give, want, reason }: TradeLapsedPayload,
  personaId: Parameters<typeof personaHolder>[0],
  words: (side: TradeSide) => string,
): string | undefined {
  const self = personaHolder(personaId);
  const mine = sameHolder(from, self);
  if (!mine && !sameHolder(to, self)) return undefined;
  const whose = mine ? "Your offer" : "The offer made to you";
  const why = reason === "time" ? "nobody took it up in time" : "it can no longer be delivered";
  return `${whose} of ${words(give)} for ${words(want)} has lapsed: ${why}.`;
}
