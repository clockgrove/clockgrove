import { expect, it } from "vitest";
import { disclosure, gold, guestWorlds, mark, scratch } from "./guest-shared-world.js";

it("gives a guest's shared_attempt the referee's refusal, no effect or mark as its outcome", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("open", true);
  const a = (await call("shared_join")).value;

  const budget = await call("shared_attempt", { token: a.token, text: "Try again." });
  expect(budget.structured).toMatchObject({
    outcome: {
      status: "refused",
      code: "referee-budget",
      reason:
        "This world has spent what it allows for free-form words for now. Named actions still work; try one of the actions look lists.",
    },
  });
  const missing = await call("shared_attempt", { token: a.token, text: "Make it disappear." });
  expect(missing.structured).toMatchObject({
    outcome: {
      status: "refused",
      code: "unavailable",
      reason:
        "That couldn't be worked out just now. Try again, or try one of the actions look lists.",
    },
  });
  const invalid = await call("shared_attempt", { token: a.token, text: "Mark the moon." });
  expect(invalid.structured).toMatchObject({
    outcome: {
      status: "refused",
      code: "invalid_output",
      reason:
        "That couldn't be worked out just now. Try again, or try one of the actions look lists.",
    },
  });
  expect(invalid.structured).not.toHaveProperty("outcome.ruling");
  const none = await call("shared_attempt", { token: a.token, text: gold });
  expect(none.structured).toMatchObject({
    outcome: {
      status: "committed",
      ruling: { changed: false, reason: "That action has no supported effect here.", disclosure },
    },
  });
  const shared = await call("shared_attempt", { token: a.token, text: scratch });
  expect(shared.structured).toMatchObject({ outcome: { status: "committed", ruling: mark } });
});
