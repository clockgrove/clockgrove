import type { LiveDecisionPoint } from "@clockgrove/kernel";
import type { PrivateGameRules } from "@clockgrove/world-pack-sdk";

export type Rules = NonNullable<PrivateGameRules["cave"]>;
type Decisions = Rules["decisions"];

export interface Exchange {
  readonly kind: "exchange";
  readonly actorId: string;
  readonly place: string;
  readonly itemId: string;
  readonly trinketId: string;
}

/** How the cave's sentences read a thing or a room by id, from the pack's names. */
export interface Reading {
  readonly thing: (id: string) => string;
  readonly room: (id: string) => string;
}

/** The collector sees only loose local objects and remembers previous exchanges. */
export function* collect(
  decision: Decisions["tinker"],
  reading: Reading,
  room: string,
  home: string,
  loose: readonly Rules["items"][number][],
  collected: readonly string[],
  remaining: readonly string[],
): Generator<LiveDecisionPoint, Exchange | undefined, string> {
  if (decision.fixed !== "collect" || room === home || room === decision.choir) return;
  const pairs = loose
    .filter((item) => item.sound && !collected.includes(item.id))
    .flatMap((item) =>
      remaining.map((trinketId) => ({ itemId: item.id, sound: item.sound, trinketId })),
    );
  if (!pairs.length) return;
  const options = pairs.map(({ itemId, sound, trinketId }, i) => ({
    key: `exchange_${i}`,
    description: `Take ${reading.thing(itemId)} (${sound}) to ${reading.room(decision.choir)} and leave ${reading.thing(trinketId)} in ${reading.room(room)}.`,
  }));
  options.push({ key: "pass", description: "Leave everything in place." });
  const choice: string = yield {
    pointId: "tinker.collect",
    actorId: decision.actorId,
    options,
    fallback: options[0]!.key,
  };
  if (choice === "pass") return;
  const { itemId, trinketId } = pairs[options.findIndex((option) => option.key === choice)]!;
  return {
    kind: "exchange",
    actorId: decision.actorId,
    place: room,
    itemId,
    trinketId,
  } as const;
}

/** The hermit's answer depends only on whether she has received her fork. */
export function answer(decision: Decisions["hermit"], returned: boolean) {
  if (decision.fixed !== "request-fork") throw new Error("Unknown hermit decision");
  return {
    kind: "speech",
    actorId: decision.actorId,
    message: returned ? decision.clue : decision.request,
  } as const;
}

export function* converse(
  decision: Decisions["hermit"],
  visitor: string,
  returned: boolean,
): Generator<LiveDecisionPoint, ReturnType<typeof answer>, string> {
  const actorId = decision.actorId;
  const trust = yield {
    pointId: "hermit.trust",
    actorId,
    options: [
      {
        key: "trust",
        description: `Trust ${visitor}. The fork is ${returned ? "back" : "missing"}.`,
      },
      { key: "doubt", description: `Decline to confide in ${visitor}.` },
    ],
    fallback: returned ? "trust" : "doubt",
  };
  const speech = answer(decision, returned);
  if (!returned)
    return trust === "trust" ? { ...speech, message: `I trust you. ${decision.request}` } : speech;
  if (trust === "doubt") return { ...speech, message: "I don't know you well enough yet." };
  const disclosure = yield {
    pointId: "hermit.secret",
    actorId,
    options: [
      { key: "share", description: `Tell ${visitor} the secret now that the fork is back.` },
      { key: "withhold", description: "Keep the secret for now." },
    ],
    fallback: "share",
  };
  return disclosure === "share" ? speech : { ...speech, message: "My secret can wait." };
}

export type Corner = {
  kind: "corner";
  actorId: string;
  place: string;
  response: string;
  message: string;
};

/** `collector` and `choir` are the pack's readings, the collector's capitalized. */
export function* corner(
  actorId: string,
  place: string,
  collector: string,
  choir: string,
): Generator<LiveDecisionPoint, Corner, string> {
  const options = [
    { key: "flee", description: `${collector} slips past you and runs.` },
    { key: "hide", description: `${collector} ducks into a crack until you turn away.` },
    { key: "bargain", description: `${collector} offers a trinket for something that sings.` },
    { key: "bluff", description: `${collector} claims to be under the protection of ${choir}.` },
  ];
  const response = yield { pointId: "tinker.corner", actorId, options, fallback: "flee" };
  return {
    kind: "corner",
    actorId,
    place,
    response,
    message: options.find((o) => o.key === response)!.description,
  };
}
