// test-tier: 0
// test-seconds: 20
// test-claim: A player of a living world gets the pictures and sound they asked for with play_look and play_act, made
//  by the media desk from their own turn alone, and the words whatever becomes of them.
// Issue 2187. Real dev:world: PostgreSQL, workerd and /mcp; real radio desk with recorded providers, loopback picture stand-in.

import { expect, it, onTestFinished } from "vitest";
import { closeRadioDesks, radioDesk } from "../../media-desk/test/radio-desk.js";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";

const IMAGE = {
  type: "image",
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC",
};

it("ends an answer with the turn's picture and clip, or why there is none", async () => {
  await lighthouseWorld(
    "",
    async ({ desk, tool, answers, last }) => {
      const provider = Promise.withResolvers<void>();
      const radio = await radioDesk({ worldKey: desk.worldKey, providerReady: provider.promise });
      onTestFinished(() => provider.resolve());
      onTestFinished(closeRadioDesks);
      desk.state.radio = radio.url;
      const ada = await tool("play_join", {});
      const { token } = ada;
      const friend = await tool("play_join", {});
      /** The parts of the last answer after its words. */
      const turn = () => (JSON.parse(answers.at(-1)!) as Body).content.slice(1);

      // Nothing is made for a player who never asked.
      const plain = await tool("play_look", { token, presents: "both" });
      expect(turn()).toEqual([]);
      expect(desk.drawn).toEqual([]);

      const seen = await tool("play_look", { token, turnMedia: "both", presents: "both" });
      expect(plain.look.heard).toEqual([
        { sound: "A low hum", text: "A low hum from the north.", exit: "north", distanceM: 2 },
      ]);
      expect(desk.state.plays).toMatchObject([
        {
          status: 202,
          body: {
            defer: true,
            world: { place: plain.look.place, heard: plain.look.heard, lines: [] },
          },
        },
      ]);
      expect(seen).toMatchObject({ look: plain.look, may: plain.may });
      expect(turn()).toEqual([
        { type: "text", text: "Picture description: You are in Lighthouse hall." },
        IMAGE,
        {
          type: "text",
          text: expect.stringContaining(
            `Sound clip pending. Call play_look with this player's token and clip "${seen.clip}"`,
          ),
        },
      ]);
      expect(seen.clip).toMatch(/^[a-f0-9-]{36}$/u);
      const collect = async (clip: string, presents = "text") => {
        await expect
          .poll(async () => (await tool("play_look", { token, clip, presents })).clip)
          .toBeUndefined();
        return turn();
      };
      const denied = async () => {
        await tool("play_look", { token: friend.token, clip: seen.clip, presents: "sound" });
        expect(turn()).toEqual([
          { type: "text", text: "Sound clip unavailable. It isn't available just now." },
        ]);
      };
      await denied();
      provider.resolve();
      const transcript = {
        type: "text",
        text: `Clip transcript: Made by AI. A low hum from the north. Narrator: ${plain.look.place.description} Narrator: Here: ${[...plain.look.people, ...plain.look.things].map(({ name }: Body) => name).join(", ")}.`,
      };
      expect(await collect(seen.clip)).toEqual([transcript]);
      await denied();
      expect(await collect(seen.clip, "sound")).toEqual([
        transcript,
        {
          type: "audio",
          mimeType: "audio/mpeg",
          data: expect.stringMatching(/^[A-Za-z0-9+/]+=*$/u),
        },
      ]);
      // The desk was given what her own look tells: the residents as people, and the other player.
      const [{ owner, answer }] = desk.drawn as unknown as [Body];
      expect(owner).toMatch(/ guest:[0-9a-f]+$/u);
      expect(answer).toMatchObject({
        guestId: ada.personaId,
        light: "daylight",
        look: { name: "Lighthouse hall", exits: [{ name: "north" }, { name: "east" }] },
      });
      expect(answer.people).toContainEqual(
        expect.objectContaining({ id: friend.personaId, kind: "visitor" }),
      );
      const drawn = [...answer.look.entities, ...answer.people].map(({ id }: Body) => id);
      const told = [...plain.look.things, ...plain.look.people].map(({ id }: Body) => id);
      expect(drawn.sort()).toEqual(told.sort());

      // An act shows where it led, and an app that shows no pictures gets the description alone.
      const go = { token, action: { kind: "go", exit: "north" }, key: "north" };
      const went = await tool("play_act", { ...go, turnMedia: "pictures" });
      expect(went.outcome).toMatchObject({ status: "committed" });
      expect(turn()).toEqual([
        { type: "text", text: "Picture description: You are in Darkness." },
        { type: "text", text: expect.stringContaining("Your app can't show this kind of media") },
      ]);
      expect(desk.drawn.at(-1)!.answer).toMatchObject({
        light: "dark",
        look: { entities: [], exits: [{ name: "south" }] },
      });
      // How it is shown is no part of the act: the same key answers the same act another way.
      const again = { ...go, turnMedia: "pictures", presents: "pictures" };
      expect((await tool("play_act", again)).outcome).toEqual(went.outcome);
      expect(last.carried).toEqual(IMAGE);

      const dark = await tool("play_act", { ...go, turnMedia: "sound", presents: "sound" });
      expect(desk.state.plays.at(-1)).toMatchObject({
        status: 202,
        body: { world: { place: went.look.place, performed: { kind: "move", target: "north" } } },
      });
      expect(dark.outcome).toEqual(went.outcome);
      const [words, audio] = await collect(dark.clip, "sound");
      expect(words.text).toContain("Footsteps.");
      expect(words.text).toContain("A low hum");
      expect(words.text).not.toContain("from the north");
      expect(words.text).toContain("Narrator: It is too dark to see.");
      expect(words.text).not.toContain("Lighthouse hall");
      expect(audio).toMatchObject({ type: "audio", mimeType: "audio/mpeg" });

      // A stalled admission never becomes a promise of a clip.
      desk.state.stallRadio = true;
      const stalled = await tool("play_look", { token, turnMedia: "sound" });
      expect(stalled.look.place).toEqual(went.look.place);
      expect(turn()).toEqual([
        { type: "text", text: "Sound clip unavailable. The desk took too long." },
      ]);
      desk.state.stallRadio = false;

      const spent = await radioDesk({ worldKey: desk.worldKey, budget: 0 });
      desk.state.radio = spent.url;
      const refused = await tool("play_look", { token, turnMedia: "sound" });
      expect(refused.look.place).toEqual(went.look.place);
      expect(turn()).toEqual([
        {
          type: "text",
          text: "Sound clip unavailable. This world has used up its media budget for now, so it comes to you in words. Try again later.",
        },
      ]);
      expect(spent.calls).toEqual([]);

      // With the desk away the words still come.
      desk.state.down = true;
      const silent = await tool("play_look", { token, turnMedia: "sound" });
      expect(silent.look.place).toEqual(went.look.place);
      expect(turn()).toEqual([
        { type: "text", text: "Sound clip unavailable. It isn't available just now." },
      ]);
      const away = await tool("play_look", { token, turnMedia: "pictures", presents: "pictures" });
      expect(away.look.place).toEqual(went.look.place);
      expect(turn()).toEqual([
        { type: "text", text: "Picture unavailable. It isn't available just now." },
      ]);
    },
    { hum: true },
  );
}, 60_000);
