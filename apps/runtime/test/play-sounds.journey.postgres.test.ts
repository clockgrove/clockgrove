// test-tier: 1
// test-seconds: 40
// test-reason: Two seeded worlds and completed radio mixes distinguish hearing from sight alone.
// test-claim: A living play turn speaks the hum's words, cuts it at the change and mixes only local performed effects.

import { expect, it } from "vitest";
import { RADIO } from "../../media-factory/test/radio-fixtures.js";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";
import { recordedFactory } from "./recorded-factory.js";

it("speaks the change and sounds only the visitor's performed acts", async () => {
  const stopped = "The hum stops. Why? Even the gulls are quiet.";
  const target = "beacon.lamp";
  const { factory, inputs, results, mixes } = recordedFactory({
    radio: {
      ...RADIO,
      places: { "Lighthouse hall": { floor: "stone" } },
      things: { [target]: "glass" },
      acts: { light: { [target]: "water" }, extinguish: { [target]: "wind" } },
    },
  });
  await lighthouseWorld(
    "",
    async ({ tool, last, sql }) => {
      const { token } = await tool("play_join", {});
      const other = await tool("play_join", {});
      const play = async (args: Body, player = token) => {
        const start = mixes.length;
        const result = await tool(args.action || args.words ? "play_act" : "play_look", {
          token: player,
          ...args,
          turnMedia: "radio",
          presents: "sound",
        });
        const world = inputs.at(-1)!.world;
        if (result.clip) {
          await expect
            .poll(
              async () =>
                (await tool("play_look", { token: player, clip: result.clip, presents: "sound" }))
                  .clip,
            )
            .toBeUndefined();
        }
        const parts = mixes.slice(start);
        return { result, world, parts, effects: parts.filter(({ role }) => role === "effect") };
      };
      const lit = await play({ action: { kind: "light", target } });
      expect(lit.result.outcome).toMatchObject({
        status: "committed",
        performed: { kind: "light", target },
      });
      const heard = lit.result.items.find((item: Body) => item.category === "hearing");
      expect(heard.text).toBe(stopped);
      expect(lit.result.perceived).toContain(stopped);
      const commandId = await sql(
        "SELECT DISTINCT command_id FROM clockgrove.events WHERE event_type='visitor.hearing'",
      );
      expect(commandId).toMatch(/^[a-f0-9-]{36}$/u);
      expect(heard.hearingCause).toEqual({
        act: "light",
        commandId,
      });
      expect(lit.world.lines).toContainEqual({
        text: stopped,
        change: { kind: "sound-stopped", sound: "A low hum", exit: "north", distanceM: 2 },
      });
      expect(lit.effects).toMatchObject([{ name: "water." }]);
      expect(last.carried).toMatchObject({ type: "audio", mimeType: "audio/mpeg" });
      expect(lit.parts).toContainEqual(expect.objectContaining({ role: "speech", words: stopped }));
      const hum = (results.at(-1)!.transcript as Body[]).find(({ name }) =>
        name?.startsWith("A low hum"),
      );
      const stop = (results.at(-1)!.transcript as Body[]).find(({ words }) => words === stopped);
      expect(hum!.start).toBe(0);
      expect(hum!.end).toBeGreaterThan(0);
      expect(hum!.end).toBeCloseTo(stop!.start, 1);
      expect(hum!.end).toBeLessThan(stop!.end);
      const expected = { text: stopped, hearingCause: heard.hearingCause };
      expect((await tool("play_why", { token, eventIds: heard.eventIds })).events).toMatchObject([
        expected,
      ]);
      const view = await tool("play_view_perceptions", { token, after: 0 });
      const recap = await tool("play_recap", { token });
      for (const items of [view.items, recap.latest])
        expect(items).toContainEqual(expect.objectContaining(expected));
      const listener = await play({}, other.token);
      expect(
        listener.result.items.find((item: Body) => item.category === "hearing"),
      ).not.toHaveProperty("hearingCause");
      expect(listener.effects).toEqual([]);
      expect(listener.world.performed).toBeUndefined();
      expect(listener.world.lines).toContainEqual(expect.objectContaining({ text: stopped }));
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
      for (const [kind, fastening] of [
        ["unfasten", "open"],
        ["fasten", "fastened"],
        ["force", "forced"],
      ] as const) {
        const action = { kind, target: "north" };
        const turn = await play({ action });
        expect(turn.result.outcome, JSON.stringify(turn.result.outcome)).toMatchObject({
          status: "committed",
          fastening,
          performed: action,
        });
        expect(turn.world.performed).toEqual(action);
        expect(turn.effects).toMatchObject([{ name: "A door." }]);
      }
      const held = await play({ action: { kind: "force", target: "beacon.larder" } });
      expect(held.result.outcome).toMatchObject({ status: "committed", fastening: "held" });
      expect(held.result.outcome.performed).toBeUndefined();
      expect(held.world.performed).toBeUndefined();
      expect(held.effects).toEqual([]);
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
    { holdMediaTime: true, factory, hum: stopped, effects: true },
  );
}, 60_000);

it("keeps the world's effects and background out of a sight-only visitor's clip", async () => {
  const { factory, inputs, mixes } = recordedFactory({
    radio: {
      ...RADIO,
      places: { "Lighthouse hall": { ambience: "water" } },
      acts: { light: { "beacon.lamp": "wind" } },
    },
  });
  await lighthouseWorld(
    "",
    async ({ tool }) => {
      const { token } = await tool("play_join", {});
      const lit = await tool("play_act", {
        token,
        action: { kind: "light", target: "beacon.lamp" },
        turnMedia: "radio",
        presents: "sound",
      });
      expect(lit.outcome.status).toBe("committed");
      const { world } = inputs[0]!;
      expect(world).toMatchObject({ withoutHearing: true, heard: [] });
      expect(world.performed).toBeUndefined();
      expect(world.lines).toEqual([]);
      if (lit.clip)
        await expect
          .poll(async () => (await tool("play_look", { token, clip: lit.clip })).clip)
          .toBeUndefined();
      expect(mixes).toEqual([]);
    },
    { holdMediaTime: true, factory, hum: true, effects: true, hearing: false },
  );
}, 60_000);
