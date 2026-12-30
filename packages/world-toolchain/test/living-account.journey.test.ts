// test-tier: 1 (30s)
// test-reason: Starts a living world
// test-seconds: 2
// test-claim: A living search answers a game's question using individual and shared notebook evidence.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { PACK_COMMANDS } from "../../simulator/cli/commands/pack.js";
import { packPorts, ports } from "../../simulator/cli/ports.js";
import { seedGenesis } from "../../simulator/src/genesis.js";
import { privateLighthouseSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { buildWorldPack } from "../../world-pack-sdk/src/index.js";
import { checkMadeGame, livingCommands } from "../src/living-checks.js";

async function accountPack(players: number) {
  return editVisitorPolicy(await privateLighthouseSource(), (policy) => ({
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
}

it("cites the player's arrival and first walk to win by account", async () => {
  const source = await accountPack(1);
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

it("confirms a shared account when only the first guest witnessed arrival", async () => {
  const answers = [{ answer: "guest-1", citation: "play-1:event:0" }];
  const steps = [1, 2].map((player) => ({ kind: "game-account", player, answers }));
  const cwd = await mkdtemp(join(tmpdir(), "shared-account-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await writePack(cwd, await accountPack(2));
  const commands = livingCommands(new Map(PACK_COMMANDS), async () => {
    throw Error("Expected flat steps");
  });
  const options = { "--pack": cwd, "--game": "journey" };
  const search = await commands
    .get("pack winnability")!
    .run({ ...options, "--max-positions": "12" });
  expect(search.result).toMatchObject({ reached: ["told"], walkthrough: steps });
  expect(search.result).not.toHaveProperty("omitted");
  const replay = await commands
    .get("pack walkthrough")!
    .run({ ...options, "--steps": JSON.stringify(steps) });
  expect(replay).toMatchObject({ status: "ok", result: { ending: "told" } });
});
