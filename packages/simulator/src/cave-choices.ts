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

/** The collector sees only loose local objects and remembers previous exchanges. */
export function* collect(
  decision: Decisions["tinker"],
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
    description: `Take ${itemId} (${sound}) to ${decision.choir} and leave ${trinketId} in ${room}.`,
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
