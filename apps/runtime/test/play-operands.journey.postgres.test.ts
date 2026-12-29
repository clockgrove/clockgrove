// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 19
// test-claim: The living play referee can select only strikes matching the player's named operands.
import { expect, it } from "vitest";
import { guestWorlds, mark, pair, scratch } from "./guest-shared-world.js";

it("binds play words to the named tool and target or does nothing", { timeout: 120_000 }, async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("open", true);
  const { token } = (await call("shared_join")).value;
  const attempt = (hints: Partial<typeof pair>) =>
    call("play_act", { token, words: scratch, ...hints });
  // The recorded answer always chooses hammer and desk. Neither can replace a named operand.
  for (const hints of [
    { toolId: pair.targetId },
    { targetId: pair.toolId },
    { ...pair, targetId: pair.toolId },
  ]) {
    expect((await attempt(hints)).structured).toMatchObject({
      outcome: { status: "refused", code: "invalid_output" },
    });
  }
  expect((await attempt(pair)).structured).toMatchObject({
    outcome: { status: "committed", ruling: mark },
  });
});
