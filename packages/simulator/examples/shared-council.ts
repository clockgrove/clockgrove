import type { SharedPack } from "./shared-world.js";

export function council({ policy, visitor, station }: SharedPack) {
  const reason = station
    ? "I lose two ration credits per filter."
    : "I lose two pennies per candle.";
  visitor.commons = {
    claimable: ["beacon.tower"],
    builderRoles: ["world-guest"],
    residentRoles: ["world-guest"],
    quorum: 2,
    votingMs: 240000,
    voters: [{ residentId: "beacon.master", work: ["sales"], weights: {} }],
    settings: [
      {
        kind: "choice",
        id: "rate",
        name: "Price",
        initial: "usual",
        options: [
          { id: "usual", label: "Usual" },
          {
            id: "low",
            label: "Lower",
            effects: [{ kind: "work", target: "sales", amount: -2, reason }],
          },
        ],
      },
    ],
  };
  policy.shops.listings.push({
    actorId: "beacon.master",
    stockId: "beacon.stock",
    tillId: "beacon.till",
    unitPrice: 4,
    equalTerms: true,
    pricing: {
      inputId: "beacon.stock",
      lowAt: 2,
      replacementCost: 1,
      premium: 1,
      beliefRef: "scripted:market",
      reason: "I may run out.",
    },
    bySetting: { settingId: "rate", amounts: { usual: 4, low: 2 } },
    limit: { units: 2, durationMs: 3600000 },
  });
}
