import { expect, it, onTestFinished } from "vitest";
import { privateGameCommand } from "../../cli/commands/winnability.js";
import { checkSharedPlay } from "../../cli/shared-play.js";
import { WINNABILITY_POSITION_LIMIT } from "../../cli/winnability.js";
import { createPrivateGameWorld } from "../../src/index.js";
import { shelfMap } from "../fixtures/humming-cave.js";
import { editVisitorPolicy, writePack } from "../fixtures/winnability.js";
import { temporaryDirectory } from "./helpers.js";

/**
 * The shared search over the humming cave: the daylit hut with the lantern, the dark mouth, and
 * the dark seep below it with the stone, found by touch only in the dark. The win needs the light
 * past the mouth, the found stone, and the stone on the hut's shelf.
 */
it("proves the humming cave winnable for two visitors, whoever leaves with the lantern or the stone", async () => {
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  // Only the engine search needs a turn-based score.
  const map = await editVisitorPolicy(await shelfMap(), (policy) => ({
    ...policy,
    game: {
      visitors: { maximum: 2 },
      points: [
        {
          id: "home",
          when: { kind: "put", objectId: "cave.stone", containerId: "cave.shelf" },
        },
      ],
      win: { points: ["home"] },
    },
  }));
  await writePack(path, map);
  const issuer = { issue: () => ({ gameId: "game-check", guestId: "guest-check" }) };
  const command = privateGameCommand((definition) => {
    const outcome = checkSharedPlay(
      createPrivateGameWorld(definition, issuer),
      issuer,
      definition.policy,
      [],
      WINNABILITY_POSITION_LIMIT,
    );
    if (!outcome) throw new Error("The search ran out of positions");
    return outcome;
  });
  const run = await command.run({ "--pack": path });
  expect(run.status).toBe("ok");
  expect(run.result).toMatchObject({ visitors: 2 });
});
