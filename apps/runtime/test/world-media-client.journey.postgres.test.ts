// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 30
// test-claim: The shared SDK discovers media and receives captions and files from the player's world alone,
//   and keeps the player's choice of pictures and sound.
import { expect, it } from "vitest";
import {
  decodeBrowserScope,
  SoundVisits,
  WorldClient,
} from "../../../packages/client/src/index.js";
import { lighthouseWorld } from "./lighthouse-world.js";
import { mediaClock } from "./media-time.js";
import { recordedFactory } from "./recorded-factory.js";

it("reads a visitor's picture and sound at their play origin", async () => {
  const clock = mediaClock();
  const { factory, inputs } = recordedFactory({ clips: true });
  const command = factory.mediaCommand;
  let damage = false;
  factory.mediaCommand = async (...args) => {
    const frame = await command(...args);
    if (!damage) return frame;
    const end = frame.indexOf(10);
    const header = JSON.parse(frame.toString("utf8", 0, end));
    header.transcript.push({ words: "untimed" });
    return Buffer.concat([Buffer.from(JSON.stringify(header)), frame.subarray(end)]);
  };
  await lighthouseWorld(
    "",
    async ({ tool, live }) => {
      const { token, personaId } = await tool("play_join", { name: "Ada" });
      const client = new WorldClient(live.origin);
      const scope = decodeBrowserScope(live.scope);
      const credential = async () => token;
      const signal = new AbortController().signal;
      expect(
        await client.readTurnMedia(credential, scope, { turnMedia: "available" }, signal),
      ).toEqual({
        version: 1,
        available: ["pictures", "painting", "strip", "sound", "radio"],
        content: [],
      });
      expect(inputs).toHaveLength(0);
      let now = 0;
      const visits = new SoundVisits({ now: () => now });
      expect(visits.returning()).toBe(true);
      now += 1799999;
      expect(visits.returning()).toBe(false);
      now += 1800000;
      expect(visits.returning()).toBe(true);
      const request = {
        turnMedia: "both" as const,
        answer: { guestId: "another" },
        lines: ["invented"],
      };
      // A cold command may miss the turn. Collect only its late parts, then
      // require the warm view to return both inline without another render.
      clock.useRealDeadline();
      const first = await client.readTurnMedia(credential, scope, request, signal);
      expect(first.answer?.guestId).toBe(personaId);
      const collectLate = async (clip: string) => {
        const collect = () =>
          client.readTurnMedia(credential, scope, { turnMedia: "radio", clip }, signal);
        await expect.poll(async () => (await collect()).clip).toBeUndefined();
        return (await collect()).content;
      };
      if (first.clip) {
        const received = [...first.content.slice(0, -1), ...(await collectLate(first.clip))];
        expect(received.map((part) => part.type).sort()).toEqual([
          "audio",
          "image",
          "text",
          "text",
        ]);
      }
      const turn = await client.readTurnMedia(credential, scope, request, signal);
      expect(turn.answer?.guestId).toBe(personaId);
      expect(turn.content).toEqual([
        {
          type: "text",
          _meta: { alt: expect.stringContaining("Lighthouse hall") },
          text: expect.stringContaining("Lighthouse hall"),
        },
        { type: "image", mimeType: "image/png", data: expect.stringMatching(/^iVBORw0KGgo/u) },
        { type: "text", text: expect.stringContaining("Clip transcript:") },
        { type: "audio", mimeType: "audio/mpeg", data: expect.any(String) },
      ]);
      expect(inputs.map((job) => job.answer.guestId)).toEqual([personaId, personaId]);
      const keep = (choices: { pictures?: boolean; sound?: boolean }) =>
        client.keepTurnMedia(credential, scope, choices, signal);
      const preferred = () =>
        client.readTurnMedia(credential, scope, { turnMedia: "preferred" }, signal);
      expect(await keep({})).toEqual({ pictures: false, sound: false });
      expect(await preferred()).toEqual({ version: 1, content: [] });
      await keep({ pictures: true });
      expect(await keep({ sound: false })).toEqual({ pictures: true, sound: false });
      const kept = await preferred();
      expect(kept.answer?.guestId).toBe(personaId);
      expect(kept.content.map(({ type }) => type)).toEqual(["text", "image"]);
      expect(await client.searchMedia(credential, scope, "the sea", signal)).toEqual({
        status: "unavailable",
        message: expect.any(String),
      });
      expect((await client.look({ token }, signal, { presents: "pictures" })).content).toEqual(
        kept.content,
      );
      const acted = await client.turn(
        { token },
        {
          action: { kind: "say", text: "Hello." },
          turnMedia: "both",
          presents: "both",
        },
      );
      expect(acted.content).toMatchObject([
        { type: "text" },
        { type: "image", mimeType: "image/png", data: expect.stringMatching(/^iVBORw0KGgo/u) },
        { type: "text" },
        { type: "audio", mimeType: "audio/mpeg", data: expect.any(String) },
      ]);
      // A view already heard is not mixed again. Someone arriving makes a new one.
      await tool("play_join", { name: "Bo" });
      damage = true;
      clock.useRealDeadline();
      const refused = await client.readTurnMedia(credential, scope, { turnMedia: "sound" }, signal);
      expect(refused.clip ? await collectLate(refused.clip) : refused.content).toEqual([
        {
          type: "text",
          _meta: { reason: "unavailable" },
          text: expect.stringContaining("unavailable"),
        },
      ]);
      expect(refused.answer?.guestId).toBe(personaId);
    },
    { clock, inline: true, art: true, factory },
  );
});
