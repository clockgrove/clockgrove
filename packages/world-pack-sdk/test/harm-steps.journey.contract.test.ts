// test-tier: 0
// test-seconds: 0.1
// test-claim: Living visitor policies bind bounded health losses to explicit causes and games without granting consent.
import { expect, it } from "vitest";
import { parseVisitorPolicy } from "../src/index.js";

const policy = {
  type: "clockgrove.visitor-policy",
  schemaVersion: 1,
  entrySpaceId: "gate",
  spaces: [{ id: "gate", name: "Gate", description: "The last wall.", exits: [] }],
  entities: [{ id: "lamp", name: "Lamp", description: "A signal lamp." }],
  livingOnly: true,
};
const siege = {
  id: "siege",
  name: "Siege",
  about: "Guard the lamp.",
  players: { min: 1, max: 1 },
  start: { on: "world" },
  endings: [
    {
      id: "dark",
      name: "Dark",
      how: "The lamp goes.",
      says: "It is dark.",
      when: { is: "thing-state", thing: "lamp", state: "gone" },
      result: "loss",
    },
  ],
};
const battle = { gameId: "siege", loss: 1500 };

it("keeps only the declared causes, costs and resident choice", () => {
  for (const harmSteps of [
    { blow: 1 },
    { battles: [battle] },
    { blow: 500, fall: 1000, collapse: 10000, deepWater: 2000, battles: [battle], residents: true },
  ]) {
    const parsed = parseVisitorPolicy({
      ...policy,
      harm: true,
      games: [siege],
      playerNeeds: { harmSteps },
    });
    expect(parsed.playerNeeds).toStrictEqual({ harmSteps });
  }
});

it("rejects unsafe steps, unknown battles and pack-supplied agreement at their fields", () => {
  const rejects = (harmSteps: unknown, suffix: string, permissions: object = { harm: true }) =>
    expect(() =>
      parseVisitorPolicy({ ...policy, games: [siege], ...permissions, playerNeeds: { harmSteps } }),
    ).toThrow(expect.objectContaining({ path: "visitorPolicy.playerNeeds.harmSteps" + suffix }));
  rejects({ blow: 1 }, "", { livingOnly: false, harm: true });
  rejects({ blow: 1 }, "", {});
  rejects({ residents: true }, "");
  rejects({ blow: 0 }, ".blow");
  rejects({ fall: -1 }, ".fall");
  rejects({ collapse: 10001 }, ".collapse");
  rejects({ deepWater: 1.5 }, ".deepWater");
  rejects({ blow: 1, residents: "yes" }, ".residents");
  rejects({ blow: 1, agree: true }, ".agree");
  rejects({ battles: [] }, ".battles");
  rejects({ battles: [battle, battle] }, ".battles[1].gameId");
  rejects({ battles: [{ ...battle, gameId: "other" }] }, ".battles[0].gameId");
  rejects({ battles: [{ ...battle, loss: 0 }] }, ".battles[0].loss");
});
