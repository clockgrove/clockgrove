// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: A player of a living world gets the pictures and sound they asked for with play_look and play_act, made
//  by the media factory from their own turn alone, and no media for a refused act.
// Issue 2187. Real dev:world: PostgreSQL, workerd and /mcp; real command with recorded providers.

import { expect, it } from "vitest";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";
import { mediaClock } from "./media-time.js";
import { recordedFactory } from "./recorded-factory.js";

const IMAGE = { type: "image", mimeType: "image/png", data: expect.stringMatching(/^iVBOR/) };

it("ends an answer with the turn's picture and clip, or why there is none", async () => {
  const clock = mediaClock();
  const makingMedia = Promise.withResolvers<void>();
  const { inputs, factory } = recordedFactory({ clips: true });
  const provider = Promise.withResolvers<void>();
  const command = factory.mediaCommand;
  const started: string[] = [];
  let stall = false;
  let holdPicture = false;
  const drawingStarted = Promise.withResolvers<void>();
  const soundStarted = Promise.withResolvers<void>();
  const picture = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<void>();
  let stalledSignal: AbortSignal | undefined;
  factory.mediaCommand = async (...args) => {
    if (holdPicture && args[0] === "draw") {
      drawingStarted.resolve();
      await picture.promise;
    }
    if (stall && args[0] === "sound") {
      soundStarted.resolve();
      stalledSignal = args[2].signal;
      args[2].ready?.();
      await stalled.promise;
    }
    if (inputs.length < 2) started.push(args[0]);
    if (args[0] === "sound" && JSON.parse(args[1].toString()).kind === "play") {
      makingMedia.resolve();
      await provider.promise;
    }
    return command(...args);
  };
  await lighthouseWorld(
    "",
    async ({ tool, answers, last, post, live, sql }) => {
      const ada = await tool("play_join", {});
      const { token } = ada;
      const friend = await tool("play_join", {});
      /** The parts of the last answer after its words. */
      const turn = () => (JSON.parse(answers.at(-1)!) as Body).content.slice(1);

      // Nothing is made for a player who never asked.
      const plain = await tool("play_look", { token, presents: "both" });
      expect(turn()).toEqual([]);
      expect((await tool("play_look", { token, turnMedia: "available" })).available).toEqual([
        "pictures",
        "painting",
        "sound",
        "radio",
      ]);
      expect(inputs).toEqual([]);

      // A refusal still has a look. Neither it nor a replay should render that look.
      const attempt = {
        token,
        action: { kind: "light", target: "beacon.larder" },
        key: "light-larder",
        presents: "both",
      };
      const refused = await tool("play_act", { ...attempt, turnMedia: "both" });
      expect(refused.outcome.status).toBe("refused");
      expect(refused.look.place).toEqual(plain.look.place);
      expect(turn()).toEqual([]);
      const replay = await tool("play_act", { ...attempt, turnMedia: "radio" });
      expect(replay.outcome).toEqual(refused.outcome);
      expect(replay).not.toHaveProperty("clip");
      expect(turn()).toEqual([]);
      expect(started).toEqual([]);
      expect(inputs).toEqual([]);

      const collect = async (clip: string, presents = "text") => {
        // Rendering time must not determine how many of the guest's 60 MCP
        // exchanges per minute this journey spends (db/schema/12_mcp.sql).
        expect(clip).toMatch(/^(?:turn-[a-f0-9]{32}|[a-f0-9]{64})$/u);
        const ready = clip.startsWith("turn-")
          ? `SELECT count(*) FROM clockgrove.turn_media WHERE clip='${clip}' AND content IS NOT NULL`
          : `SELECT count(*) FROM clockgrove.world_media WHERE moment='${clip}' AND NOT pending AND NOT superseded`;
        await expect.poll(() => sql(ready)).toBe("1");
        expect(await tool("play_look", { token, clip, presents })).toEqual({});
        return turn();
      };
      clock.useRealDeadline();
      const seen = await tool("play_look", { token, turnMedia: "both", presents: "both" });
      expect(plain.look.heard).toEqual([
        { sound: "A low hum", text: "A low hum from the north.", exit: "north", distanceM: 2 },
      ]);
      expect(seen).toMatchObject({ look: plain.look, may: plain.may });
      const pair = [
        {
          type: "text",
          _meta: { alt: expect.stringContaining("You are in Lighthouse hall") },
          text: expect.stringContaining("You are in Lighthouse hall"),
        },
        IMAGE,
        { type: "text", text: expect.stringContaining("You are in Lighthouse hall") },
        { type: "audio", mimeType: "audio/mpeg", data: expect.any(String) },
      ];
      if (seen.clip) {
        const inline = turn().slice(0, -1);
        const late = await collect(seen.clip, "both");
        expect(inline[1]?.type === "audio" ? [...late, ...inline] : [...inline, ...late]).toEqual(
          pair,
        );
      }
      expect(started.toSorted()).toEqual(["draw", "sound"]);
      if (seen.clip) await tool("play_look", { token, turnMedia: "both", presents: "both" });
      expect(turn()).toEqual(pair);
      const route = "/v1/runtime/visitors/turn";
      const scope = { version: 1, ...live.scope };
      const http = await post(route, { scope, turnMedia: "sound", presents: "sound" }, token);
      expect(((await http.json()) as Body).content).toEqual(turn().slice(2));
      clock.expireWhen(makingMedia.promise);
      const pending = await tool("play_look", { token, turnMedia: "radio", presents: "sound" });
      expect(pending.clip).toMatch(/^[a-f0-9]{64}$/u);
      expect(turn()).toEqual([
        { type: "text", text: expect.stringContaining("Radio play pending.") },
      ]);
      const denied = async () => {
        await tool("play_look", { token: friend.token, clip: pending.clip, presents: "sound" });
        expect(turn()).toEqual([
          {
            type: "text",
            _meta: { reason: "unavailable" },
            text: "Radio play unavailable. It isn't available just now.",
          },
        ]);
      };
      await denied();
      provider.resolve();
      const transcript = {
        type: "text",
        text: `Clip transcript: Made by AI. A low hum from the north. Narrator: ${plain.look.place.description} Narrator: Here: ${[...plain.look.people, ...plain.look.things].map(({ name }: Body) => name).join(", ")}.`,
      };
      expect(await collect(pending.clip)).toEqual([
        transcript,
        {
          type: "text",
          _meta: { reason: "client_cannot" },
          text: expect.stringContaining("Your app can't show this kind of media"),
        },
      ]);
      await denied();
      expect(await collect(pending.clip, "sound")).toEqual([
        transcript,
        {
          type: "audio",
          mimeType: "audio/mpeg",
          data: expect.stringMatching(/^[A-Za-z0-9+/]+=*$/u),
        },
      ]);
      const kept = await post(
        route,
        { scope, turnMedia: "radio", clip: pending.clip, presents: "sound" },
        token,
      );
      expect(((await kept.json()) as Body).content).toEqual(turn());
      const jobs = inputs.length;
      const same = await post(route, { scope, turnMedia: "radio", presents: "sound" }, token);
      expect(((await same.json()) as Body).content).toEqual(turn());
      expect(inputs).toHaveLength(jobs);
      expect(inputs.at(-1)).toMatchObject({
        world: { place: plain.look.place, heard: plain.look.heard, lines: [] },
      });
      // The factory was given what her own look tells: the residents as people, and the other player.
      const { answer } = inputs[0]!;
      expect(answer).toMatchObject({
        guestId: ada.personaId,
        light: "ambient",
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
      expect(went.clip ? await collect(went.clip) : turn()).toEqual([
        {
          type: "text",
          _meta: { alt: expect.stringContaining("You are in Darkness") },
          text: expect.stringContaining("You are in Darkness"),
        },
        {
          type: "text",
          _meta: { reason: "client_cannot" },
          text: expect.stringContaining("Your app can't show this kind of media"),
        },
      ]);
      expect(inputs.at(-1)!.answer).toMatchObject({
        light: "dark",
        look: { entities: [], exits: [{ name: "south" }] },
      });
      // How it is shown is no part of the act: the same key answers the same act another way.
      await tool("play_act", { token, action: { kind: "go", exit: "south" } });
      const again = { ...go, turnMedia: "pictures", presents: "pictures" };
      const repeated = await tool("play_act", again);
      expect(repeated.outcome).toEqual(went.outcome);
      if (repeated.clip) await collect(repeated.clip, "pictures");
      expect(last.carried).toEqual(IMAGE);
      expect(inputs.at(-1)!.answer.light).toBe("dark");

      const dark = await tool("play_act", { ...go, turnMedia: "radio", presents: "sound" });
      expect(dark.outcome).toEqual(went.outcome);
      const [words, audio] = dark.clip ? await collect(dark.clip, "sound") : turn();
      expect(inputs.at(-1)).toMatchObject({
        world: { place: went.look.place, performed: { kind: "move", target: "north" } },
      });
      expect(words.text).toContain("Footsteps.");
      expect(words.text).toContain("A low hum");
      expect(words.text).not.toContain("from the north");
      expect(words.text).toContain("Narrator: It is too dark to see.");
      expect(words.text).not.toContain("Lighthouse hall");
      expect(audio).toMatchObject({ type: "audio", mimeType: "audio/mpeg" });

      const count = inputs.length;
      await tool("play_act", { ...go, turnMedia: "radio", presents: "sound" });
      expect(turn()).toEqual([words, audio]);
      expect(inputs).toHaveLength(count);

      const listen = { token, action: { kind: "listen" }, key: "listen" };
      const heard = await tool("play_act", listen);
      expect(heard.outcome.text).toBe("You listen. A low hum from the north.");
      const listenPicture = { ...listen, turnMedia: "pictures", presents: "pictures" };
      const heardView = await tool("play_act", listenPicture);
      if (heardView.clip) {
        expect(heardView.outcome).toEqual(heard.outcome);
        expect(await collect(heardView.clip, "pictures")).toContainEqual(IMAGE);
        await tool("play_act", listenPicture);
      }
      expect(turn()[0]).toEqual({ type: "text", text: heard.outcome.text });
      expect(turn()).toContainEqual(IMAGE);

      await tool("play_join", { name: "Bo" });
      holdPicture = true;
      clock.expireWhen(drawingStarted.promise, "none");
      const drawing = await tool("play_look", {
        token,
        turnMedia: "pictures",
        presents: "pictures",
      });
      expect(drawing.clip).toMatch(/^turn-/u);
      picture.resolve();
      const shown = await collect(drawing.clip, "pictures");
      expect(shown[0].text).toContain("Bo (visitor, new)");
      const familiar = await tool("play_look", {
        token,
        turnMedia: "pictures",
        presents: "pictures",
      });
      const next = familiar.clip ? await collect(familiar.clip, "pictures") : turn();
      expect(next[0].text).toContain("Bo (visitor),");

      stall = true;
      clock.expireWhen(soundStarted.promise, "first");
      const delayed = await tool("play_look", { token, turnMedia: "both", presents: "both" });
      expect(stalledSignal?.aborted).toBe(false);
      expect(delayed.look.place).toEqual(plain.look.place);
      expect(delayed.clip).toMatch(/^turn-/u);
      expect(turn()).toEqual([
        expect.objectContaining({ type: "text" }),
        IMAGE,
        { type: "text", text: expect.stringContaining(delayed.clip) },
      ]);
      stalled.resolve();
      expect(await collect(delayed.clip, "sound")).toMatchObject([
        { type: "text" },
        { type: "audio" },
      ]);
    },
    { hum: true, factory, inline: true, clock },
  );
}, 60_000);
