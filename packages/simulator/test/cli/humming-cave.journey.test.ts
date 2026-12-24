import { expect, it, onTestFinished } from "vitest";
import { privateGameCommand } from "../../cli/commands/winnability.js";
import { checkSharedPlay } from "../../cli/shared-play.js";
import { WINNABILITY_POSITION_LIMIT } from "../../cli/winnability.js";
import { createPrivateGameWorld } from "../../src/index.js";
import { writeHummingCave } from "../fixtures/humming-cave.js";
import { temporaryDirectory } from "./helpers.js";

type World = ReturnType<typeof createPrivateGameWorld>;
type Play = ReturnType<World["sharedPlay"]>;

/**
 * The shared search over the humming cave: the daylit hut with the lantern, the dark mouth, and
 * the dark seep below it with the stone, found by touch only in the dark. The win needs the light
 * past the mouth, the found stone, and the stone on the hut's shelf. `without` takes one rule out:
 * `recall` refuses a thing no present visitor holds, and `shown` refuses a hidden thing's pickup to
 * a visitor who has not found it.
 */
async function search(without?: "recall" | "shown") {
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  await writeHummingCave(path);
  const issuer = { issue: () => ({ gameId: "game-check", guestId: "guest-check" }) };
  const command = privateGameCommand((definition) => {
    const world = createPrivateGameWorld(definition, issuer);
    const narrowed = (play: Play): Play => ({
      ...play,
      act(position, guestId, action) {
        const { possessions, senses } = position.turn;
        if (
          without === "recall" &&
          action.kind === "recall" &&
          !possessions.some(({ objectId }) => objectId === action.objectId)
        )
          return undefined;
        if (
          without === "shown" &&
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
  const run = await search();
  expect(run.status).toBe("ok");
  expect(run.result).toMatchObject({ visitors: 2 });
});

it("finds the humming cave trapped without the recall of a leaver's things", async () => {
  // Without the recall, the lantern a leaver took below strands the other above the first dark room.
  const stranded = await search("recall");
  expect(stranded.status).toBe("failed");
  expect(stranded.refusal?.message).toMatch(
    /^The visitors who remain cannot win: guest-2 in hut holding nothing; lantern in (mouth|seep)/,
  );
});

it("finds the humming cave trapped without a carried-out stone shown in the light", async () => {
  // Without the stone shown, a stone its finder leaves in daylight is out of the other's sight.
  const unseen = await search("shown");
  expect(unseen.status).toBe("failed");
  expect(unseen.refusal?.message).toContain("stone in hut");
});
