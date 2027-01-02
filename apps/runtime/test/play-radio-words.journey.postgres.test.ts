// test-tier: 1
// test-seconds: 20
// test-claim: A play clip names carried things, removes game and event identifiers from speech and tells the factory which
//   players it names, though they have left.
// test-reason: A real living world must deliver another guest's speech through the radio factory.
import { expect, it } from "vitest";
import { lighthouseWorld } from "./lighthouse-world.js";
import { recordedFactory } from "./recorded-factory.js";

it("speaks the player's own names for handles in outcomes and other players' acts", async () => {
  const { factory, inputs, mixes } = recordedFactory({
    // Five lines are checked at once, arrivals and departures among them.
    limit: 200000,
  });
  await lighthouseWorld(
    "",
    async ({ tool }) => {
      const { token } = await tool("play_join", {});
      const carry = await tool("play_act", {
        token,
        action: { kind: "carry", act: "pickup", thingId: "beacon.lamp" },
      });
      expect(carry.look.carried).toContainEqual(
        expect.objectContaining({ id: "beacon.lamp", name: "Lamp" }),
      );
      const friend = await tool("play_join", { name: "Bo" });
      const citation = crypto.randomUUID();
      const text = `Take beacon.lamp (${citation}).`;
      await tool("play_act", {
        token: friend.token,
        action: { kind: "emote", text: "points at beacon.lamp." },
      });
      await tool("play_leave", { token: friend.token });
      const said = await tool("play_act", {
        token,
        action: { kind: "say", text },
        turnMedia: "radio",
        presents: "sound",
      });
      expect(said.outcome.text).toContain(text);
      expect(said.look.people).toEqual([]);
      if (said.clip)
        await expect
          .poll(
            async () =>
              (await tool("play_look", { token, clip: said.clip, presents: "sound" })).clip,
          )
          .toBeUndefined();
      const lines = mixes.flatMap(({ words }) => (words ? [words] : []));
      expect(said.items).toContainEqual(
        expect.objectContaining({ text: "It is your turn in Table." }),
      );
      expect(lines).toContain("It is your turn in Table.");
      expect(lines).toContain("You said: Take Lamp.");
      expect(lines).toContain("Bo points at Lamp.");
      expect(inputs.at(-1)).toMatchObject({ visitors: ["Bo"], world: { people: [] } });
      expect(lines.join(" ")).not.toMatch(/game-1|beacon\.lamp|persona-guest-/u);
      expect(lines.join(" ")).not.toContain(citation);
    },
    {
      holdMediaTime: true,
      factory,
      effects: true,
      games: [
        {
          id: "table",
          name: "Table",
          about: "Take the larder.",
          start: { on: "world" },
          players: { min: 2, max: 2 },
          turns: {
            acts: ["take"],
            pieces: ["beacon.larder"],
            leaveOnExit: false,
            phases: [{ id: "choose", first: 1, rule: "ordered", end: { count: 1 } }],
          },
          endings: [
            {
              id: "tower",
              name: "Top",
              how: "Climb.",
              says: "Done.",
              when: { is: "player-in", space: "beacon.tower" },
              result: "win",
            },
          ],
        },
      ],
    },
  );
});
