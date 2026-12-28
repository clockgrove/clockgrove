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

  const strike = { toolId: action.toolId, targetId: "beacon.glass", use: "strike" };
  const ask = await world.act("ada", "visitor.use", strike);
  expect(ask.refusal).toMatchObject({
    code: "confirmation-required",
    reason: "This will permanently break Glass.",
  });
  expect(ask.events).toEqual([]);
  expect(world.thing(strike.targetId)).toBeDefined();
  const yes = await world.act("ada", "visitor.use", { ...strike, confirmCommandId: ask.commandId });
  expect(yes.refusal).toBeUndefined();
  expect(world.thing(strike.targetId)).toBeUndefined();
});
