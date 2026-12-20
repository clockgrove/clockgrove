import type { PrivateGameRules } from "@clockgrove/world-pack-sdk";

export type Rules = NonNullable<PrivateGameRules["cave"]>;
type Decisions = Rules["decisions"];

/** The collector sees only loose local objects and remembers previous exchanges. */
export function collect(
  decision: Decisions["tinker"],
  room: string,
  home: string,
  loose: readonly Rules["items"][number][],
  collected: readonly string[],
) {
  if (decision.fixed !== "collect" || room === home || room === decision.choir) return;
  const trinketId = decision.trinkets[collected.length];
  const item = loose.find((i) => i.sound && !collected.includes(i.id));
  if (!trinketId || !item) return;
  return {
    kind: "exchange",
    actorId: decision.actorId,
    place: room,
    itemId: item.id,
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
