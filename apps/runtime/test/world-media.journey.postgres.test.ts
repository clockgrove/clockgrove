// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 30
// test-claim: Shared visitors receive only their own command output, keep their words on overload and pay once across HTTP and MCP.

import { expect, it } from "vitest";
import { localFactory } from "../../../infra/media-factory.js";
import { decodeBrowserScope, WorldClient } from "../../../packages/client/src/index.js";
import { turnDecoder } from "../../../packages/client/src/turn-media.js";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";
import { mediaClock } from "./media-time.js";
import { recordedFactory } from "./recorded-factory.js";
import { type Answer, wholeTurn } from "./whole-turn.js";

it("draws and paints the authenticated lighthouse turn and keeps play open on overload", async () => {
  const clock = mediaClock();
  const makingMedia = Promise.withResolvers<void>();
  const { factory } = recordedFactory();
  const finishPainting = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const jobs: string[] = [];
  const making = {
    painter: { model: "openai/gpt-image-2.6-sunburst", maxMicrousd: 80000 },
    reader: { maxMicrousd: 26000 },
    sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxMicrousd: 20000 },
    speech: { maxMicrousd: 5000 },
    check: { maxMicrousd: 20000 },
  };
  await lighthouseWorld(
    "",
    async ({ whole: tool, client, answers, post, live, sql }) => {
      const { token, personaId } = await tool("play_join", { name: "Ada" });
      const scope = { version: 1, ...live.scope };
      const route = "/v1/runtime/visitors/turn";
      const request = { turnMedia: "pictures", presents: "pictures" };
      const content = () => (JSON.parse(answers.at(-1)!) as Body).content.slice(1);
      const png = (part: Body) => {
        expect(part.mimeType).toBe("image/png");
        expect(Buffer.from(part.data, "base64").subarray(0, 8).toString("hex")).toBe(
          "89504e470d0a1a0a",
        );
      };
      const available = await post(route, { scope, turnMedia: "available" }, token);
      expect(await available.json()).toEqual({
        version: 1,
        available: ["pictures", "painting", "strip"],
        content: [],
      });
      clock.useRealDeadline();
      const draw = await post(route, { scope, ...request }, token);
      expect(draw.status).toBe(200);
      const body = (await draw.json()) as Body;
      expect(body.answer.guestId).toBe(personaId);
      const drawing = await wholeTurn(
        { clip: body.clip, content: body.content },
        async (clip) =>
          (
            await post(route, { scope, turnMedia: "radio", clip, presents: "pictures" }, token)
          ).json() as Promise<Answer>,
      );
      expect(drawing[0]!.text).toContain("Lighthouse hall");
      png(drawing[1]!);
      await tool("play_look", { token, ...request });
      expect(content()).toEqual(drawing);
      const paint = { ...request, turnMedia: "painting" };
      const charge = () =>
        sql("SELECT charged_microusd FROM clockgrove.rerun_budgets WHERE purpose='media'");
      try {
        clock.expireWhen(makingMedia.promise);
        const slow = await post(route, { scope, ...paint }, token);
        const pending = (await slow.json()) as Body;
        expect(pending.answer.guestId).toBe(personaId);
        expect(pending.content).toEqual([
          { type: "text", text: "The world is still painting this scene. Look again to see it." },
        ]);
        expect(await charge()).toBe("100000");
        await tool("play_look", { token, ...paint });
        expect(content()).toEqual([
          { type: "text", text: "The world is still painting this scene. Look again to see it." },
        ]);
        expect(await charge()).toBe("100000");
        // The same view is drawn once.
        expect(jobs).toEqual(["draw", "paint"]);
      } finally {
        finishPainting.resolve();
      }
      await expect.poll(charge).toBe("44000");
      await tool("play_look", { token, ...paint });
      expect(content()[0].text).toContain("Made by AI");
      expect(content()[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
      expect(Buffer.from(content()[1].data, "base64").subarray(0, 3).toString("hex")).toBe(
        "ffd8ff",
      );
      expect(content().map((part: Body) => part.type)).toEqual(["text", "image", "text"]);
      expect(content()[0].text).toMatch(/^Made by AI\./u);
      expect(content()[0].text).not.toMatch(/carry|last look/u);
      expect(content()[2]).toEqual({
        type: "text",
        text: expect.stringMatching(/^You carry: nothing\./u),
        _meta: {
          alt: content()[2].text,
          facts: { carried: [], changes: [], compared: true, conditions: expect.any(Array) },
        },
      });
      const paid = await post(route, { scope, ...paint }, token);
      const decoded = turnDecoder({ turnMedia: "painting" })(await paid.json());
      expect(decoded.content).toEqual(content());
      expect(await charge()).toBe("44000");
      expect(jobs).toEqual(["draw", "paint"]);
      const bodyFacts = content()[2]._meta.facts;
      await tool("play_act", { token, ...paint, action: { kind: "listen" } });
      expect(content().at(-1)._meta.facts).toEqual(bodyFacts);
      const friend = await tool("play_join", { name: "Bo" });
      const forged = { ...request, answer: body.answer };
      const foreign = { ...scope, worldId: scope.worldId + "-other" };
      for (const turnMedia of ["pictures", "painting", "strip", "sound", "radio"]) {
        const ask = { scope, turnMedia, presents: "both" };
        expect((await post(route, { ...ask, answer: body.answer }, friend.token)).status).toBe(400);
        expect((await post(route, { ...ask, scope: foreign }, token)).status).toBe(403);
      }
      expect(await charge()).toBe("44000");
      const refused = await client.callTool({
        name: "play_look",
        arguments: { token: friend.token, ...forged },
      });
      expect(refused.isError).toBe(true);
      expect(jobs).toHaveLength(2);
      clock.expireWhen(started.promise, "none");
      const occupying = post(route, { scope, ...request }, friend.token);
      try {
        await Promise.race([
          started.promise,
          occupying.then(() => {
            throw new Error("Expected an occupied slot");
          }),
        ]);
        const busy = await post(route, { scope, ...paint }, token);
        const words = (await busy.json()) as Body;
        expect(words.answer.guestId).toBe(personaId);
        expect(words.content).toEqual([
          {
            type: "text",
            _meta: { reason: "busy" },
            text: "Painting unavailable. The world is busy.",
          },
        ]);
        const look = await tool("play_look", { token, ...request });
        expect(look.look.place.name).toBe("Lighthouse hall");
        // Free drawings of two players go side by side.
        png(content()[1]);
        expect(await charge()).toBe("44000");
      } finally {
        release.resolve();
      }
      const other = (await (await occupying).json()) as Body;
      expect(other.answer.guestId).toBe(friend.personaId);
      if (other.clip) {
        expect(other.clip).toMatch(/^turn-[a-f0-9]{32}$/u);
        await expect
          .poll(() =>
            sql(
              `SELECT count(*) FROM clockgrove.turn_media WHERE clip='${other.clip}' AND content IS NOT NULL`,
            ),
          )
          .toBe("1");
        await tool("play_look", { token: friend.token, clip: other.clip, presents: "pictures" });
        png(content()[1]);
      } else png(other.content[1]);
      // A view drawn before needs no job. Someone arriving makes a new one.
      await tool("play_join", { name: "Cy" });
      for (const turnMedia of ["pictures", "painting"]) {
        const failed = await tool("play_look", { token, ...request, turnMedia });
        expect(failed.look.place.name).toBe("Lighthouse hall");
        expect(content()).toEqual([
          {
            type: "text",
            _meta: { reason: "unavailable" },
            text: expect.stringContaining("unavailable. It isn't available just now."),
          },
        ]);
      }
    },
    {
      clock,
      inline: true,
      art: true,
      factory: {
        spendCapMicrousd: 300000,
        mediaFactory: (await localFactory(
          JSON.stringify({ paid: { allowanceMicrousd: 300000, limitMicrousd: 100000, making } }),
          "recording",
        ))!,
        mediaCommand: async (verb, frame, options) => {
          jobs.push(verb);
          if (jobs.length > 4) throw new Error("lost command");
          if (verb === "paint") {
            makingMedia.resolve();
            await finishPainting.promise;
          }
          if (jobs.length === 3) {
            started.resolve();
            await release.promise;
          }
          return factory.mediaCommand(verb, frame, options);
        },
      },
    },
  );
});

it("plays in words with generation off even when file uploads are enabled", async () => {
  await lighthouseWorld("", async ({ tool, answers, uploads, live, post }) => {
    const { token } = await tool("play_join", {});
    const plain = await tool("play_look", { token });
    const { available } = await tool("play_look", { token, turnMedia: "available" });
    expect(available).toEqual([]);
    const client = new WorldClient(live.origin);
    const result = await client.readTurnMedia(
      async () => token,
      decodeBrowserScope(live.scope),
      { turnMedia: "available" },
      new AbortController().signal,
    );
    expect(result).toEqual({ version: 1, available: [], content: [] });
    const seen = await tool("play_look", { token, turnMedia: "both", presents: "both" });
    expect(seen.look).toEqual(plain.look);
    expect(JSON.parse(answers.at(-1)!).content.slice(1)).toEqual([
      {
        type: "text",
        _meta: { reason: "off" },
        text: "Pictures and sound unavailable. Media is off.",
      },
    ]);
    const http = await post(
      "/v1/runtime/visitors/turn",
      { scope: { version: 1, ...live.scope }, turnMedia: "available" },
      token,
    );
    expect(await http.json()).toEqual({ version: 1, available: [], content: [] });
    expect(uploads.intakes).toEqual([]);
  });
});
