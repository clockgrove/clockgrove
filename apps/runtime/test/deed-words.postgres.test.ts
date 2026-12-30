// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2.7
// test-claim: The database searches a belief about a deed by the same words the engine discloses and
//   answers with
import { type BelievedDeed, type DeedKind, memorySearchText } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { openJournalDatabase } from "./journal-request.js";

const seen = { at: 1, source: "seen", since: 1 } as const;
const told = { at: 1, source: "told", tellerId: "smith", since: 1 } as const;
const doer = { personId: "ada", confidence: 9000, source: "seen", since: 1 } as const;
const cases: [DeedKind, BelievedDeed, string][] = [
  [
    "took",
    { ...seen, placeId: "hall", thingId: "stew", part: true, ownerId: "keeper", doer },
    "ada took some of stew of keeper in hall seen",
  ],
  [
    "forced",
    { ...seen, source: "heard", heard: { at: "yard", distance: 1, way: "hall" } },
    "someone forced something toward hall heard",
  ],
  [
    "broke",
    { ...told, thingId: "jar", doer: { ...doer, personId: undefined, height: "tall" } as never },
    "someone tall broke jar told by smith; who: seen, confidence 9000",
  ],
  [
    "shoved",
    { ...told, ownerId: "keeper", doer },
    "ada shoved keeper told by smith; who: seen, confidence 9000",
  ],
  [
    "broke",
    {
      ...{ ...seen, source: "heard", thingId: "jar" },
      doer: { ...doer, source: "told", tellerId: "smith", confidence: 3750 },
      details: { thingId: { source: "heard", confidence: 1875, since: 2 } },
    },
    "ada broke jar heard; who: told by smith, confidence 3750; what: heard, confidence 1875",
  ],
  [
    "took",
    {
      ...{ ...told, placeId: "hall", thingId: "jar", ownerId: "keeper" },
      heard: { at: "yard", distance: 1, way: "hall" },
      doer: { ...told, personId: "ada", confidence: 9500 },
      details: {
        thingId: { ...told, confidence: 9500 },
        ownerId: { ...told, confidence: 9000 },
        placeId: { ...told, tellerId: "cook", confidence: 9000 },
        heard: { source: "heard", confidence: 8000, since: 1 },
      },
    } as never,
    "ada took jar of keeper in hall toward hall told by smith; who: told by smith, confidence 9500; what: told by smith, confidence 9500; where: told by cook, confidence 9000; sound: heard, confidence 8000",
  ],
  [
    "took",
    { ...seen, thingId: "jar", ownerId: "keeper", allowed: true, doer },
    "ada took jar of keeper with leave seen",
  ],
  ["shoved", seen, "someone shoved someone seen"],
  ["gave", { ...seen, thingId: "jar", ownerId: "keeper", doer }, "ada gave jar to keeper seen"],
  ["returned", { ...seen, ownerId: "keeper" }, "someone returned something to keeper seen"],
];

it("says each deed as the engine does", async () => {
  const database = await openJournalDatabase(1);
  try {
    for (const [relation, deed, words] of cases) {
      const payload = {
        proposition: { subject: "deed:1", relation, object: "smith" },
        deed,
        status: "active",
        confidence: 9000,
      };
      const text = `belief ${words} (active, confidence 9000)`;
      expect(memorySearchText("belief", payload as never)).toBe(text);
      expect(
        await database.truth(
          `SELECT clockgrove.cognitive_search_text('BeliefRevised', '${JSON.stringify(payload)}'::jsonb)`,
        ),
      ).toBe(text);
    }
  } finally {
    await database.close();
  }
});
