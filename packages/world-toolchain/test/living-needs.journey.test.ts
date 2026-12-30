// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 3
// test-claim: The living win search respects a hidden hand and explores mixed skill outcomes.
import { expect, it } from "vitest";
import { packPorts, ports } from "../../simulator/cli/ports.js";
import { seedGenesis } from "../../simulator/src/genesis.js";
import { privateLighthouseSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { swingTest } from "../../simulator/test/fixtures/skill-test.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { buildWorldPack } from "../../world-pack-sdk/src/index.js";
import { checkMadeGame } from "../src/living-checks.js";

it("requires both keys for the gallery and counts a refused skill outcome as no progress", async () => {
  const act = { kind: "moved", spaceId: "beacon.gallery" };
  async function check(deal: number, skill = false) {
    const source = await editVisitorPolicy(await privateLighthouseSource(), (policy) => ({
      ...policy,
      livingOnly: true,
      maximumPlayers: 1,
      sharedGuests: true,
      spaces: policy.spaces.map((space) => ({
        ...space,
        exits: space.exits.filter((e) => e.name === "north"),
      })),
      mobility: {
        ...policy.mobility,
        archetypes: policy.mobility!.archetypes.map((a) => ({ ...a, mobility: "anchored" })),
      },
      holdings: [
        {
          id: "keys",
          game: "journey",
          stream: "weather",
          pieces: ["red", "blue"].map((id) => ({ id, name: id })),
          deal,
          outside: "nothing",
        },
      ],
      games: [
        {
          id: "journey",
          name: "Race",
          about: "Climb.",
          players: { min: 1, max: 1 },
          start: { on: "players" },
          ...(skill && { tests: [{ ...swingTest, act }] }),
          needs: ["red", "blue"].map((piece) => ({
            when: skill ? { kind: "skill", test: "swing", result: "poor" } : act,
            piece,
            refusal: "Both keys please.",
          })),
          endings: [
            {
              id: "top",
              name: "Top",
              how: "Climb.",
              says: "Up.",
              when: { is: "player-in", space: "beacon.gallery" },
              result: "win",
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
  expect(await check(1)).toMatchObject({
    status: "failed",
    result: { complete: true, forcedWin: false, reached: [] },
  });
  expect(await check(2)).toMatchObject({
    status: "ok",
    result: { complete: true, forcedWin: true, reached: ["top"] },
  });
  expect(await check(1, true)).toMatchObject({
    status: "ok",
    result: { complete: true, forcedWin: false, reached: ["top"] },
  });
});
