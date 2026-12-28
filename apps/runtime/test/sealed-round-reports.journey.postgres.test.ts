// test-tier: 1
// test-seconds: 52
// test-claim: Non-orderers receive the round report alongside public speech and only their own whispers.
// test-reason: Account filtering and deadline delivery meet in the running town.
import { expect, it } from "vitest";
import { HOUR, nightTown } from "./night-town.js";

it("reports a leader's round to non-orderers with only the words they heard", async ({
  onTestFinished,
}) => {
  const acts = ["say", "whisper"];
  const phase = {
    id: "night",
    rule: "sealed",
    conflicts: "none",
    missing: "hold",
    lengthMs: 600_000,
    deadlineMs: 72 * HOUR,
    advance: false,
    from: "leader",
    orders: { most: 2, kinds: acts },
  };
  const { call, ada, bo } = await nightTown(onTestFinished, 3, undefined, [
    {
      id: "valleys",
      name: "Valleys",
      about: "One set of orders a day.",
      start: { on: "world" },
      players: { min: 1, max: 4 },
      turns: { pieces: ["beacon.hammer"], leaveOnExit: false, acts, phases: [phase] },
      endings: [
        {
          id: "late",
          name: "Late",
          how: "Wait.",
          says: "It is late.",
          when: { is: "elapsed", ms: 10_000 * HOUR },
          result: "neither",
        },
      ],
    },
  ]);
  const cal = (await call("shared_join")).value;
  const orders = [
    { type: "visitor.say", payload: { text: "The lantern is lit." } },
    {
      type: "visitor.whisper",
      payload: {
        text: "Behind the gate.",
        recipient: { kind: "persona", personaId: bo.personaId },
      },
    },
  ];
  const result = await call("play_act", {
    token: ada.token,
    action: { kind: "game-orders", gameId: "game-1", round: 1, orders },
  });
  expect(result.value.outcome).toMatchObject({ status: "committed" });
  const last = async (token: string) =>
    (await call("play_games", { token })).value.playing[0].lastRound;
  await expect.poll(() => last(bo.token)).toMatchObject({ round: 1, participation: "unasked" });
  for (const token of [bo.token, cal.token]) {
    const items: unknown[] = (await call("play_look", { token })).value.items;
    expect(items).toContainEqual(
      expect.objectContaining({
        category: "round",
        private: true,
        text: expect.stringContaining("You were not asked to order."),
      }),
    );
    const text = JSON.stringify(items);
    expect(text).toContain("The lantern is lit.");
    expect(text.includes("Behind the gate.")).toBe(token === bo.token);
  }
});
