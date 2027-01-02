// test-tier: 1
// test-seconds: 40
// test-claim: A silent way, latch and drop keep the spoken turn and leave the return walk audible.
// test-reason: Play the authored style through living receipts and the completed factory mixes.
import { expect, it } from "vitest";
import { RADIO } from "../../media-factory/test/radio-fixtures.js";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";
import { recordedFactory } from "./recorded-factory.js";

it("silences a latch, a floor impact and one direction of a walk", async () => {
  const lamp = "beacon.lamp";
  const { factory, mixes } = recordedFactory({
    radio: {
      ...RADIO,
      places: { "Lighthouse hall": { floor: "stone" } },
      things: { [lamp]: "glass" },
      ways: { north: null },
      acts: { unfasten: { east: null }, drop: { [lamp]: null }, pickup: { [lamp]: "wind" } },
    },
  });
  await lighthouseWorld(
    "",
    async ({ tool }) => {
      const { token } = await tool("play_join", {});
      const play = async (args: Body, kind: string, target: string, effects: string[]) => {
        const start = mixes.length;
        const result = await tool("play_act", {
          token,
          ...args,
          turnMedia: "radio",
          presents: "sound",
        });
        expect(result.outcome).toMatchObject({ status: "committed", performed: { kind, target } });
        if (result.clip)
          await expect
            .poll(
              async () =>
                (await tool("play_look", { token, clip: result.clip, presents: "sound" })).clip,
            )
            .toBeUndefined();
        const parts = mixes.slice(start);
        expect(parts, kind).toContainEqual(expect.objectContaining({ role: "bed" }));
        if (args.words || kind === "move")
          expect(parts, kind).toContainEqual(expect.objectContaining({ role: "speech" }));
        expect(
          parts.filter((part) => part.role === "effect").map((part) => part.name),
          kind,
        ).toEqual(effects);
      };
      await play({ words: "Undo the latch." }, "unfasten", "east", []);
      await play({ action: { kind: "carry", act: "pickup", thingId: lamp } }, "pickup", lamp, [
        "wind.",
      ]);
      await play({ action: { kind: "carry", act: "drop", thingId: lamp } }, "drop", lamp, []);
      await play({ action: { kind: "unfasten", target: "north" } }, "unfasten", "north", [
        "A door.",
      ]);
      await play({ action: { kind: "go", exit: "north" } }, "move", "north", []);
      await play({ action: { kind: "go", exit: "south" } }, "move", "south", ["Footsteps."]);
    },
    { holdMediaTime: true, factory, hum: true, effects: true },
  );
}, 60_000);
