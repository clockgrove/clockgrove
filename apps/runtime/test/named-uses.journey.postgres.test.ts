// test-tier: 1
// test-seconds: 20
// test-claim: A guest can repeat an offered use in the pack's words and confirm it without a model, but cannot undo it.
// test-reason: A real Worker and PostgreSQL judge the look, warning and committed receipt.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("offers a use in the author's words and accepts those words with confirmation", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("chart", true, undefined, {
    modelsOff: true,
    time: "play",
    policy: {
      carrying: true,
      uses: [
        {
          name: "tap",
          before: "Tap the desk",
          after: "The room echoes.",
          targetId: "beacon.desk",
          tools: ["beacon.axe-01", "beacon.hammer"],
          held: true,
        },
        {
          name: "unroll",
          before: "Unroll the chart",
          after: "The chart unfurls across the desk.",
          targetId: "beacon.desk",
          irreversible: true,
          requires: "closed",
          opens: true,
        },
      ],
    },
  });
  const { token, look, may } = (await call("play_start", { entry: "one", time: "play" })).value;
  const act = { kind: "use", use: "unroll", targetId: "beacon.desk" };
  expect(look.useChoices).toEqual([{ act, says: "Unroll the chart" }]);
  expect(may.act).toContainEqual(act);
  const input = { token, words: "unroll the chart!" };
  const warning = (await call("play_act", input)).value.outcome;
  expect(warning).toMatchObject({
    status: "refused",
    code: "confirmation-required",
    confirm: expect.any(String),
  });
  const result = (await call("play_act", { ...input, confirm: warning.confirm })).value;
  expect(result.outcome).toMatchObject({
    status: "committed",
    after: "The chart unfurls across the desk.",
    text: "The chart unfurls across the desk.",
  });
  expect(result.look.useChoices).toBeUndefined();
  expect(result.may.act).not.toContainEqual(act);
  expect((await call("play_undo", { token })).value.outcome).toMatchObject({
    status: "refused",
    code: "nothing-to-undo",
  });
  const toolId = "beacon.hammer";
  const taken = (
    await call("play_act", { token, action: { kind: "carry", act: "pickup", thingId: toolId } })
  ).value;
  expect(taken.look.useChoices).toMatchObject([
    { act: { use: "tap", toolId }, says: "Tap the desk" },
  ]);
  const tapped = (await call("play_act", { token, words: "Tap the desk" })).value;
  expect(tapped.outcome).toMatchObject({ status: "committed", after: "The room echoes." });
});
