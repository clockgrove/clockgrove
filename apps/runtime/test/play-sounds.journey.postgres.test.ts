// test-tier: 0
// test-seconds: 20
// test-claim: A living play turn speaks the hum's words, cuts it at the change and mixes only local performed effects.

import { expect, it, onTestFinished } from "vitest";
import { closeRadioDesks, RADIO, radioDesk } from "../../media-desk/test/radio-desk.js";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";

it("speaks the change and sounds only the visitor's performed acts", async () => {
  await lighthouseWorld(
    "",
    async ({ desk, tool, last }) => {
      const target = "beacon.lamp";
      const radio = await radioDesk({
        worldKey: desk.worldKey,
        radio: {
          ...RADIO,
          places: { "Lighthouse hall": { floor: "stone" } },
          things: { [target]: "glass" },
          acts: { light: { [target]: "water" }, extinguish: { [target]: "wind" } },
        },
      });
      onTestFinished(closeRadioDesks);
      desk.state.radio = radio.url;
      const { token } = await tool("play_join", {});
      const other = await tool("play_join", {});
      const play = async (args: Body, player = token) => {
        const start = radio.mixes.length;
        const result = await tool(args.action || args.words ? "play_act" : "play_look", {
          token: player,
          ...args,
          turnMedia: "sound",
        });
        const world = (desk.state.plays.at(-1)!.body as Body).world;
        if (result.clip) {
          await expect
            .poll(
              async () =>
                (await tool("play_look", { token: player, clip: result.clip, presents: "sound" }))
                  .clip,
            )
            .toBeUndefined();
        }
        const parts = radio.mixes.slice(start).flatMap(({ parts }) => parts);
        return { result, world, parts, effects: parts.filter(({ role }) => role === "effect") };
      };
      const lit = await play({ action: { kind: "light", target } });
      expect(lit.result.outcome).toMatchObject({
        status: "committed",
        performed: { kind: "light", target },
      });
      const heard = lit.result.items.find((item: Body) => item.category === "hearing");
      expect(heard.text).toMatch(/^The hum stops\. Why\? light \([a-f0-9-]{36}\)\.$/u);
      expect(lit.world.lines).toContainEqual({
        text: "The hum stops.",
        change: { kind: "sound-stopped", sound: "A low hum", exit: "north", distanceM: 2 },
      });
      expect(lit.effects).toMatchObject([{ name: "water." }]);
      expect(last.carried).toMatchObject({ type: "audio", mimeType: "audio/mpeg" });
      expect(lit.parts).toContainEqual(
        expect.objectContaining({ role: "speech", words: "The hum stops." }),
      );
      expect(lit.parts).toContainEqual(
        expect.objectContaining({
          role: "bed",
          distanceM: 2,
          file: expect.stringMatching(/-cut$/u),
        }),
      );
      expect((await tool("play_why", { token, eventIds: heard.eventIds })).events).toHaveLength(1);
      const listener = await play({}, other.token);
      expect(listener.effects).toEqual([]);
      expect(listener.world.lines).toContainEqual(
        expect.objectContaining({ text: "The hum stops." }),
      );
      expect((await play({ action: { kind: "light", target } })).world.performed).toBeUndefined();
      const out = await play({ action: { kind: "extinguish", target } });
      expect(out.effects).toMatchObject([{ name: "wind." }]);
      const refused = await play({ action: { kind: "light", target: "beacon.larder" } });
      expect(refused.result.outcome.status).toBe("refused");
      expect(refused.effects).toEqual([]);
      const door = await play({ words: "Undo the latch." });
      expect(door.result.outcome).toMatchObject({
        performed: { kind: "unfasten", target: "east" },
      });
      expect(door.effects).toMatchObject([{ name: "A door." }]);
      const carry = (act: string) => play({ action: { kind: "carry", act, thingId: target } });
      const picked = await carry("pickup");
      expect(picked.world.performed, JSON.stringify(picked.result.outcome)).toEqual({ kind: "pickup", target });
      expect(picked.effects).toEqual([]);
      expect((await carry("drop")).effects).toMatchObject([
        { name: "Lamp falls on the stone floor." },
      ]);
      const id = crypto.randomUUID();
      const said = await play({ action: { kind: "say", text: "Look here (" + id + ")." } });
      expect(said.result.outcome.text).toContain(id);
      expect(said.world.lines).toContainEqual({ text: "You said: Look here." });
      const listened = await play({}, other.token);
      expect(listened.world.lines).toContainEqual(
        expect.objectContaining({ text: "Look here.", speaker: expect.anything() }),
      );
      expect(JSON.stringify(listened.world.lines)).not.toContain(id);
    },
    { hum: true, effects: true },
  );
}, 60_000);
