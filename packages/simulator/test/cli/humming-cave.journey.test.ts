import { expect, it, onTestFinished } from "vitest";
import { privateGameCommand } from "../../cli/commands/winnability.js";
import { checkSharedPlay } from "../../cli/shared-play.js";
import { WINNABILITY_POSITION_LIMIT } from "../../cli/winnability.js";
import { createPrivateGameWorld } from "../../src/index.js";
import { writeHummingCave } from "../fixtures/humming-cave.js";
import { readEnvelope, runExecutable, temporaryDirectory } from "./helpers.js";

async function cave() {
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  await writeHummingCave(path);
  return path;
}

type World = ReturnType<typeof createPrivateGameWorld>;
type Play = ReturnType<World["sharedPlay"]>;

/**
 * The shared search over a world without one rule: `recall` refuses a thing no present visitor
 * holds, and `shown` refuses a hidden thing's pickup to a visitor who has not found it.
 */
async function without(rule: "recall" | "shown", path: string) {
  const issuer = { issue: () => ({ gameId: "game-check", guestId: "guest-check" }) };
  const command = privateGameCommand((definition) => {
    const world = createPrivateGameWorld(definition, issuer);
    const narrowed = (play: Play): Play => ({
      ...play,
      act(position, guestId, action) {
        const { possessions, senses } = position.turn;
        if (
          rule === "recall" &&
          action.kind === "recall" &&
          !possessions.some(({ objectId }) => objectId === action.objectId)
        )
          return undefined;
        if (
          rule === "shown" &&
          action.kind === "pickup" &&
          ["stone", "visitor-object-1"].includes(action.objectId) &&
          !senses.discoveries.some((found) => found.personaId === guestId)
        )
          return undefined;
        return play.act(position, guestId, action);
      },
    });
    const outcome = checkSharedPlay(
      { ...world, sharedPlay: (trusted) => narrowed(world.sharedPlay(trusted)) },
      issuer,
      definition.policy,
      [],
      WINNABILITY_POSITION_LIMIT,
    );
    if (!outcome) throw new Error("The search ran out of positions");
    return outcome;
  });
  return await command.run({ "--pack": path });
}

it("proves the humming cave winnable for two visitors, whoever leaves with the lantern or the stone", async () => {
  const path = await cave();
  const run = await runExecutable(["pack", "winnability", "--pack", path]);
  expect(run.stderr).toBe("");
  const { exitCode, result } = readEnvelope(run.stdout);
  expect(exitCode).toBe(0);
  expect(result).toMatchObject({ visitors: 2 });

  // Without the recall, the lantern a leaver took below strands the other above the first dark room.
  const stranded = await without("recall", path);
  expect(stranded.status).toBe("failed");
  expect(stranded.refusal?.message).toMatch(
    /^The visitors who remain cannot win: guest-2 in hut holding nothing; lantern in (mouth|seep)/,
  );
  // Without the stone shown, a leaver's stone dropped in daylight is out of the other's sight.
  const unseen = await without("shown", path);
  expect(unseen.status).toBe("failed");
  expect(unseen.refusal?.message).toContain("stone in hut");
});
