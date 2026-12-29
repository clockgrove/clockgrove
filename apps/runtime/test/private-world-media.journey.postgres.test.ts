// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 30
// test-claim: Private HTTP and MCP share the player's world command and paid results.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { PrivateGameClient } from "../../../packages/client/src/index.js";
import {
  lighthouseSource,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { call, serve } from "./private-game-http.js";
import { art, recordedFactory } from "./recorded-factory.js";

it("renders only this private player's answer across HTTP and MCP", async () => {
  const pack = await mkdtemp(join(tmpdir(), "game-media-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const kinds = ["picture", "voice", "comic_strip", "ambient_sound"];
  const narrator = { defaultId: "plain", voices: [{ id: "plain", style: "Use short sentences." }] };
  await writePack(
    pack,
    await lighthouseSource((policy) => ({
      ...policy,
      narrator,
      allowedMedia: kinds,
      guestMedia: kinds,
    })),
  );
  const room = (held: boolean) =>
    JSON.stringify({
      light: "daylight",
      pieces: [
        { kind: "place", words: "Lighthouse hall" },
        ...["north", "east"].map((words) => ({ kind: "way", words })),
        ...["Keeper", "Larder", "Cistern", "Hammer", "Desk", "Chair", "Chest", "Axe", "Glass"]
          .filter((words) => !held || words !== "Hammer")
          .map((words) => ({ kind: "thing", words })),
      ],
    });
  // The second painting reuses the reader that passed the board on the first.
  const readings = [art.readings.board, room(false), room(true)];
  const { factory, inputs, results } = recordedFactory({ clips: true, readings });
  // Reserve room for three paintings in a single strip.
  factory.mediaFactory.paid.limitMicrousd *= 3;
  await serve(
    pack,
    async ({ origin }) => {
      const { token, answer } = await call(origin, "", undefined, {});
      const { gameId } = answer;
      const path = "/" + gameId + "/media/turn";
      const turn = (turnMedia: string, extra = {}, status = 200, who = token) =>
        call(origin, path, who, { turnMedia, presents: "both", ...extra }, status);
      async function tool(name: string, args: object) {
        const reply = await fetch(origin + "/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: { gameId, token, presents: "both", ...args } },
          }),
        });
        return ((await reply.json()) as { result: Record<string, any> }).result;
      }
      const available = ["pictures", "painting", "strip", "sound", "radio"];
      expect((await turn("available")).available).toEqual(available);
      const client = new PrivateGameClient(origin);
      expect(
        (await client.readTurnMedia(gameId, token, { turnMedia: "available" })).available,
      ).toEqual(available);
      const look = (await tool("look", { turnMedia: "available" })).structuredContent;
      expect(look.available).toEqual(available);
      const other = await call(origin, "", undefined, {});
      for (const form of available) {
        await turn(form, {}, 403, other.token);
        for (const extra of [{ answer }, { scene: {} }, { lines: ["mine"] }])
          await turn(form, extra, 400);
      }
      expect(inputs).toHaveLength(0);
      const picture = await turn("pictures");
      expect(picture.content[1].mimeType).toBe("image/png");
      expect(picture.answer.narrator).toEqual(narrator);
      expect(look.answer).toEqual(picture.answer);
      expect(inputs[0]!.answer).toEqual(picture.answer);
      const collect = async (form: "radio" | "painting" | "strip", mcp = false) => {
        const read = async (clip?: string) => {
          if (!mcp)
            return client.readTurnMedia(
              gameId,
              token,
              form === "radio" ? { turnMedia: form, ...(clip && { clip }) } : { turnMedia: form },
            );
          const reply = await tool("look", { turnMedia: form, ...(clip && { clip }) });
          return { content: reply.content.slice(1), clip: reply.structuredContent.clip };
        };
        const first = await read();
        if (!first.clip && !/took too long|still painting/.test(first.content[0].text))
          return first;
        let result = first;
        await expect
          .poll(async () => {
            result = await read(first.clip);
            return result.content[0].text;
          })
          .not.toMatch(/still making|pending|took too long|still painting/);
        return result;
      };
      const painting = await collect("painting");
      expect(painting.content[1]?.type, painting.content[0].text).toBe("image");
      expect(results[1]?.painted).toBe(true);
      expect((await collect("painting", true)).content).toEqual(painting.content);
      expect(inputs.map((job) => job.layout)).toEqual([undefined, undefined, "band", "band"]);
      const radio = await collect("radio");
      expect(radio.content[1]?.mimeType, radio.content[0].text).toBe("audio/mpeg");
      expect((await collect("radio", true)).content).toEqual(radio.content);
      expect(inputs).toHaveLength(5);
      await call(origin, "/" + gameId + "/act", token, {
        kind: "pickup",
        objectId: "beacon.hammer",
      });
      const pickup = await collect("painting");
      expect(pickup.content[2].text).toContain("Since your last look: you took Hammer");
      expect(inputs.at(-1)?.before.turn).toBe(0);
      for (const kind of ["drop", "pickup"])
        await call(origin, "/" + gameId + "/act", token, { kind, objectId: "beacon.hammer" });
      // The strip starts its own board check outside the scene shelf.
      readings.push(art.readings.board, room(true), room(false), room(true));
      const panels = await collect("strip");
      expect(panels.content[1]?.type, JSON.stringify(results.at(-1))).toBe("image");
      const strip = await collect("strip", true);
      expect(inputs.at(-1)?.panels?.map((panel: { turn: number }) => panel.turn)).toEqual([
        1, 2, 3,
      ]);
      expect(strip.content.map((part: { type: string }) => part.type)).toEqual([
        "text",
        "image",
        "text",
        "image",
        "text",
        "image",
      ]);
      expect([0, 2, 4].map((i) => strip.content[i].text.includes("You carry: Hammer"))).toEqual([
        true,
        false,
        true,
      ]);
      expect(panels.content).toEqual(strip.content);
      expect(inputs).toHaveLength(8);
      await call(origin, "/" + gameId + "/act", token, { kind: "drop", objectId: "beacon.hammer" });
      for (const mcp of [false, true]) {
        const again = await collect("painting", mcp);
        expect(again.content[2].text).toContain("Since your last look: you put down Hammer");
        expect(inputs.at(-1)).toMatchObject({
          layout: "band",
          before: { turn: 3 },
          seen: expect.arrayContaining(["beacon.hammer"]),
        });
      }
    },
    Date.now,
    factory,
  );
});
