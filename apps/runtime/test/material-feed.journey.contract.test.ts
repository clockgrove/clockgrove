// test-tier: 0
// test-seconds: 1
// test-claim: Pack-weighted deterministic feed owner preserves every grouped event citation and
//   literal ranking

import { decodeOpaqueId } from "@clockgrove/contracts";
import type { MaterialityPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type MaterialFeedCandidate, rankMaterialFeed } from "../src/material-feed.js";

const policy: MaterialityPolicy = {
  type: "clockgrove.materiality-policy",
  weights: {
    semanticImportance: 2,
    relationshipRelevance: 3,
    memberRelevance: 4,
    novelty: 5,
    consequence: 6,
    unresolvedPromises: 7,
    lifecycle: 8,
    safety: 9,
    currentInterest: 10,
  },
};
const event = (
  n: number,
  category: MaterialFeedCandidate["category"],
  signals = {},
): MaterialFeedCandidate => ({
  eventId: decodeOpaqueId(`event-${n}`, "EventId"),
  position: BigInt(n),
  simTimeMs: BigInt(n),
  category,
  eventType: `${category}.changed`,
  objectId: decodeOpaqueId("actor-a", "ObjectId"),
  text: `Recorded event ${n}.`,
  signals,
});

it("ranks the same reader signals and journal deterministically with literal policy scores", () => {
  const journal = [
    event(1, "weather", { semanticImportance: 2 }),
    event(2, "lifecycle", { lifecycle: 1 }),
    event(3, "routine", { memberRelevance: 2 }),
  ];
  const first = rankMaterialFeed(journal, policy);
  expect(first.map((item) => [item.id, item.score])).toEqual([
    ["event-3", 8n],
    ["event-2", 8n],
    ["event-1", 4n],
  ]);
  const bytes = (value: unknown) =>
    JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  expect(bytes(rankMaterialFeed([...journal].reverse(), policy))).toBe(bytes(first));
  expect(rankMaterialFeed([event(1, "weather", { currentInterest: 1 })], policy)[0]?.score).toBe(
    10n,
  );
});

it("groups repetitive movement and resource events without losing any source or inventing text", () => {
  const result = rankMaterialFeed(
    [event(1, "movement"), event(2, "resource"), event(3, "movement"), event(4, "resource")],
    policy,
  );
  expect(
    result.map((item) => ({ ids: item.sourceEventIds, texts: item.texts, score: item.score })),
  ).toEqual([
    { ids: ["event-4", "event-2"], texts: ["Recorded event 4.", "Recorded event 2."], score: 0n },
    { ids: ["event-3", "event-1"], texts: ["Recorded event 3.", "Recorded event 1."], score: 0n },
  ]);
});
