// test-tier: 1 (30s)
// test-reason: Starts a living world
// test-seconds: 2
// test-claim: A living search answers a game's question using the player's own recorded arrival and walk.
import { expect, it } from "vitest";
import { packPorts, ports } from "../../simulator/cli/ports.js";
import { seedGenesis } from "../../simulator/src/index.js";
import { privateLighthouseSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { buildWorldPack } from "../../world-pack-sdk/src/index.js";
import { checkMadeGame } from "../src/living-checks.js";

it("cites the player's arrival and first walk to win by account", async () => {
  const source = await editVisitorPolicy(await privateLighthouseSource(), (policy) => ({
    ...policy,
    livingOnly: true,
    maximumPlayers: 1,
    sharedGuests: true,
    notebook: true,
    spaces: policy.spaces.map((space) => ({
      ...space,
      exits: space.exits.filter((e) => e.name === "north"),
    })),
    mobility: {
      ...policy.mobility,
      archetypes: policy.mobility!.archetypes.map((a) => ({ ...a, mobility: "anchored" })),
    },
    games: [
      {
        id: "journey",
        name: "Walk",
        about: "Record the walk.",
        players: { min: 1, max: 1 },
        start: { on: "players" },
        question: [
          { ask: "Who came first?", event: "joined", answer: "person" },
          { ask: "Where did they go?", event: "moved", answer: "place" },
        ],
        endings: [
          {
            id: "told",
            name: "Told",
            how: "Explain.",
            says: "You remembered.",
            result: "win",
            when: { is: "account-held" },
          },
        ],
      },
    ],
  }));
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(built.error.message);
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(seeded.error.message);
  expect(await checkMadeGame(source, seeded.value)).toMatchObject({
    status: "ok",
    result: {
      complete: true,
      reached: ["told"],
      walkthrough: [
        { kind: "move", player: 1, exit: "north" },
        {
          kind: "game-account",
          player: 1,
          answers: [
            { answer: "guest-1", citation: "play-1:event:0" },
            { answer: "beacon.gallery", citation: "play-3:event:0" },
          ],
        },
      ],
    },
  });
});
