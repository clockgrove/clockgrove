import type { WorldBehaviorPolicy } from "@clockgrove/domain";
import type { VisitorPolicy } from "@clockgrove/world-pack-sdk";

/** Only the names of supported shared acts cross the discovery boundary, never pack contents. */
export function sharedFeatures(
  policy: VisitorPolicy,
  behavior: WorldBehaviorPolicy | null,
  elements: boolean,
  privatePlay: boolean,
) {
  const { commons } = policy;
  let high = false;
  let steady = false;
  for (const space of policy.spaces) {
    for (const { way } of space.exits) {
      if (way?.high) high = true;
      if (way?.steady) steady = true;
    }
  }
  return [
    ...(commons?.claimable.length
      ? ["claim", "keep", "release", "share", "exclude", "unexclude"]
      : []),
    ...(commons?.lots.length ? ["build", "describe", "access"] : []),
    ...(commons?.recipes.length ? ["make", "name"] : []),
    ...(commons?.voters?.length ? ["tell-vote"] : []),
    ...(commons?.settings.length ? ["propose", "vote"] : []),
    ...(behavior?.plots ? ["plots"] : []),
    ...(behavior ? ["deliveries"] : []),
    ...(behavior?.trading ? ["trades"] : []),
    ...(behavior?.ownership ? ["owning"] : []),
    ...(behavior?.amounts ? ["amounts"] : []),
    ...(behavior?.shops ? ["shops"] : []),
    ...(policy.knowHow?.length ? ["knowing"] : []),
    ...(policy.mobility
      ? ["lift", "hold-for", "ask-hold", "accept-hold", "decline-hold", "end-hold"]
      : []),
    ...(high ? ["leg-up"] : []),
    ...(steady ? ["steady", "hold-open"] : []),
    ...(policy.mobility || high || steady ? ["accept", "decline", "let-go"] : []),
    ...(policy.holdings?.length ? ["holding"] : []),
    ...(policy.games?.length ? ["games"] : []),
    ...(policy.games?.some((game) => game.question) ? ["game-account"] : []),
    ...(policy.games?.some((game) => game.endings.some((ending) => ending.carryover))
      ? ["game-writing"]
      : []),
    ...(behavior?.amounts?.clashes?.length ? ["amount-clash"] : []),
    ...(policy.residentDecisions?.length ? ["decisions"] : []),
    ...(elements ? ["elements"] : []),
    ...(privatePlay ? ["undoing"] : []),
  ];
}

export function listedFeatures(value: unknown): ReadonlySet<string> {
  return new Set(Array.isArray(value) ? value.filter((id) => typeof id === "string") : []);
}
