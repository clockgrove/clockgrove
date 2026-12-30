// test-tier: 1
// test-seconds: 25
// test-claim: With models off, a guest can report a plan, undo it, hear it as hearsay and learn of its cancellation.
// test-reason: Guest talk uses the worker, private PostgreSQL memories and the living world's undo log.
import { expect, it } from "vitest";
import { journey, keeper } from "./living-play.js";

it("answers only from the resident's surviving reports", async (ctx) => {
  const { run, replays } = await journey(ctx, {
    tellDeeds: true,
    policy: { livingOnly: true },
  });
  const { token } = await run("play_start", { entry: "one", time: "play" });
  const act = async (action: object) => {
    const { outcome } = await run("play_act", { token, action });
    expect(outcome).toMatchObject({ status: "committed" });
    return outcome.reply?.text;
  };
  const report = (status: string) =>
    act({ kind: "say", text: status + ": Ada | market | beacon.gallery | 60000" });
  const ask = (text = "What is coming up?") => act({ kind: "talk", personId: keeper, text });
  await report("Plan");
  expect((await run("play_undo", { token })).outcome).toMatchObject({ status: "committed" });
  expect(await ask()).toBe("I don't know.");
  await report("Plan");
  expect(await ask()).toBe("Ada planned market at Chart gallery for 60000 ms. Someone told me.");
  await report("Cancelled");
  expect(await ask()).toBe("I don't know.");
  expect(await ask("How did market go?")).toBe(
    "Ada's market at Chart gallery for 60000 ms was cancelled. Someone told me.",
  );
  await replays();
});
