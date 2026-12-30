// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: Destructive blows and ignition of unmarked objects wait for confirmation of the same act.
import { expect, it } from "vitest";
import { chairInputs, chairSource } from "../../simulator/test/damage-inputs.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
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

it("asks before a flame sets unmarked wood alight", async () => {
  const objectId = "beacon.hammer",
    targetId = "beacon.desk";
  const source = await chairSource({ fire: true }, [
    { subject: objectId, fact: "heat", status: "confirmed", value: "burning" },
  ]);
  source.manifest.elementClasses = ["ash and iron", "pine"].map((material) => ({
    material,
    class: "wood",
    status: "confirmed",
  }));
  const world = await living(await editVisitorPolicy(source, (policy) => policy));
  await world.join("ada");
  await world.play(["ada", chairInputs[0]]);
  const action = { kind: "hold", objectId, targetId };
  const warning = await world.act("ada", "visitor.commons", { action });
  expect(warning.refusal).toMatchObject({
    code: "confirmation-required",
    reason: "This will set the target on fire. It can burn to ash.",
  });
  expect(warning.events).toEqual([]);
  const heat = () => world.state().elements?.things[targetId]?.heat;
  expect(heat()).toBe("cold");
  const accepted = await world.act("ada", "visitor.commons", {
    action,
    confirmCommandId: warning.commandId,
  });
  expect(accepted.refusal).toBeUndefined();
  expect(heat()).toBe("burning");
});
