// test-tier: 1 (30s)
// test-reason: Starts a living world
// test-seconds: 2
// test-claim: A living search answers a game's question using individual and shared notebook evidence.
import { expect, it } from "vitest";
import { packPorts, ports } from "../../simulator/cli/ports.js";
import { seedGenesis } from "../../simulator/src/index.js";
import { privateLighthouseSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { buildWorldPack } from "../../world-pack-sdk/src/index.js";
import { checkMadeGame } from "../src/living-checks.js";

async function search(players: number) {
  const source = await editVisitorPolicy(await privateLighthouseSource(), (policy) => ({
    ...policy,
    livingOnly: true,
    maximumPlayers: players,
    sharedGuests: true,
    notebook: true,
    spaces: policy.spaces.map((space) => ({
      ...space,
      exits: space.exits.filter((e) => players === 1 && e.name === "north"),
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
        players: { min: players, max: players },
        start: { on: "players" },
        question: [
          { ask: "Who came first?", event: "joined", answer: "person" },
          ...(players === 1
            ? [{ ask: "Where did they go?", event: "moved", answer: "place" }]
            : []),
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
  return checkMadeGame(source, seeded.value);
}

it("cites the player's arrival and first walk to win by account", async () => {
  expect(await search(1)).toMatchObject({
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

it("confirms a shared account when only the first guest witnessed arrival", async () => {
  const answers = [{ answer: "guest-1", citation: "play-1:event:0" }];
  expect(await search(2)).toMatchObject({
    status: "ok",
    result: {
      complete: true,
      reached: ["told"],
      walkthrough: [
        { kind: "game-account", player: 1, answers },
        { kind: "game-account", player: 2, answers },
      ],
    },
  });
});
