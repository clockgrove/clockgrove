// test-tier: 0
// test-seconds: 2
// test-claim: A physical blow that would destroy an unmarked target waits for the same act to be confirmed.
import { expect, it } from "vitest";
import { chairInputs, chairSource } from "../../simulator/test/damage-inputs.js";
import { living } from "./living-lighthouse.js";

it("warns before an unmarked destructive use and binds the answer", async () => {
  const world = await living(await chairSource({}));
  await world.join("ada");
  await world.play(["ada", chairInputs[0]]);
  const action = chairInputs[1];
  const hit = () => world.act("ada", "visitor.use", { action });
  expect((await hit()).refusal).toBeUndefined();
  const warning = await hit();
  expect(warning.code).toBe("confirmation-required");
  expect(warning.events).toEqual([]);
  expect(world.thing(action.targetId)?.damage?.step).toBe("cracked");
  const accepted = await world.act("ada", "visitor.use", {
    action,
    confirmCommandId: warning.commandId,
  });
  expect(accepted.refusal).toBeUndefined();
  expect(world.thing(action.targetId)).toBeUndefined();
});
