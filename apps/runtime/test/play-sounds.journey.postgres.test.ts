// test-tier: 1
// test-seconds: 40
// test-reason: Two seeded worlds and completed radio mixes distinguish hearing from sight alone.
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
      const hum = desk.state.transcript.find(({ name }) => name?.startsWith("A low hum"));
      const stop = desk.state.transcript.find(({ words }) => words === "The hum stops.");
      expect(hum!.start).toBe(0);
      expect(hum!.end).toBeGreaterThan(0);
      expect(hum!.end).toBeCloseTo(stop!.start, 1);
      expect(hum!.end).toBeLessThan(stop!.end);
      expect((await tool("play_why", { token, eventIds: heard.eventIds })).events).toHaveLength(1);
      const listener = await play({}, other.token);
      expect(listener.effects).toEqual([]);
      expect(listener.world.performed).toBeUndefined();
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
      expect(picked.world.performed).toEqual({ kind: "pickup", target });
      expect(picked.effects).toEqual([]);
      expect((await carry("drop")).effects).toMatchObject([
        { name: "Lamp falls on the stone floor." },
      ]);
      const id = crypto.randomUUID();
      const said = await play({
        action: { kind: "say", text: "Look at beacon.lamp (" + id + ")." },
      });
      expect(said.result.outcome.text).toContain(id);
      expect(said.world.lines).toContainEqual({ text: "You said: Look at Lamp." });
      expect(said.parts).toContainEqual(
        expect.objectContaining({ words: "You said: Look at Lamp." }),
      );
      const listened = await play({}, other.token);
      expect(listened.world.lines).toContainEqual(
        expect.objectContaining({ text: "Look at Lamp.", speaker: expect.anything() }),
      );
      expect(JSON.stringify(listened.world.lines)).not.toContain(id);
      expect(JSON.stringify(listened.world.lines)).not.toContain("Why?");
    },
    { hum: true, effects: true },
  );
}, 60_000);

it("keeps the world's effects and background out of a sight-only visitor's clip", async () => {
  await lighthouseWorld(
    "",
    async ({ desk, tool }) => {
      const radio = await radioDesk({
        worldKey: desk.worldKey,
        radio: {
          ...RADIO,
          places: { "Lighthouse hall": { ambience: "water" } },
          acts: { light: { "beacon.lamp": "wind" } },
        },
      });
      onTestFinished(closeRadioDesks);
      desk.state.radio = radio.url;
      const { token } = await tool("play_join", {});
      const lit = await tool("play_act", {
        token,
        action: { kind: "light", target: "beacon.lamp" },
        turnMedia: "sound",
      });
      expect(lit.outcome.status).toBe("committed");
      const { world } = desk.state.plays[0]!.body as Body;
      expect(world).toMatchObject({ withoutHearing: true, heard: [] });
      expect(world.performed).toBeUndefined();
      expect(world.lines).toEqual([]);
      if (lit.clip)
        await expect
          .poll(async () => (await tool("play_look", { token, clip: lit.clip })).clip)
          .toBeUndefined();
      expect(radio.mixes).toEqual([]);
    },
    { hum: true, effects: true, hearing: false },
  );
}, 60_000);
