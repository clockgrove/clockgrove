// test-tier: 1
// test-seconds: 12
// test-claim: A witness at the brace remembers its displacement when the way is forced from outside.
// test-reason: Two players on opposite sides of a way need real journal projections.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("records the shift on the visible side of a forced way", async ({ onTestFinished }) => {
  const thing = "beacon.chair";
  const { call } = await (await guestWorlds(onTestFinished))("force", true, undefined, {
    time: "play",
    policy: { livingOnly: true, carrying: true, notebook: true },
    facts: [
      { subject: thing, fact: "mass", value: 5000 },
      { subject: thing, fact: "material", value: "oak" },
      { subject: thing, fact: "size", value: "armful" },
    ],
  });
  const join = async () => (await call("shared_join")).value.token;
  const here = await join(),
    there = await join();
  const act = async (token: string, action: object) => {
    const { outcome } = (await call("play_act", { token, action })).value;
    expect(outcome, JSON.stringify([action, outcome])).toMatchObject({ status: "committed" });
  };
  await act(there, { kind: "go", exit: "north" });
  await act(here, { kind: "carry", act: "pickup", thingId: thing });
  await act(here, { kind: "brace", objectId: thing, exit: "north" });
  await act(there, { kind: "force", target: "south" });
  const history = async (token: string) =>
    (await call("play_why", { token, thing })).value.entries.map((e: { text: string }) => e.text);
  const shifted = "Chair shifts aside as the way is forced open.";
  expect(await history(here)).toContain(shifted);
  expect(await history(there)).not.toContain(shifted);
});
