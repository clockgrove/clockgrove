// test-tier: 0
// test-seconds: 15
// test-claim: Private HTTP and MCP share the player's world command and paid results.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  lighthouseSource,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { call, serve } from "./private-game-http.js";
import { recordedFactory } from "./recorded-factory.js";

it("renders only this private player's answer across HTTP and MCP", async () => {
  const pack = await mkdtemp(join(tmpdir(), "game-media-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const kinds = ["picture", "voice", "comic_strip", "ambient_sound"];
  await writePack(
    pack,
    await lighthouseSource((policy) => ({ ...policy, allowedMedia: kinds, guestMedia: kinds })),
  );
  const { factory, inputs } = recordedFactory({ clips: true });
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
      expect((await tool("look", { turnMedia: "available" })).structuredContent.available).toEqual(
        available,
      );
      const other = await call(origin, "", undefined, {});
      await turn("pictures", {}, 403, other.token);
      for (const extra of [{ answer }, { scene: {} }, { lines: ["mine"] }])
        await turn("pictures", extra, 400);
      expect(inputs).toHaveLength(0);
      const picture = await turn("pictures");
      expect(picture.content[1].mimeType).toBe("image/png");
      expect(inputs[0]!.answer).toEqual(picture.answer);
      const painting = await turn("painting");
      expect(painting.content[1]?.type, painting.content[0].text).toBe("image");
      expect((await tool("look", { turnMedia: "painting" })).content.slice(1)).toEqual(
        painting.content,
      );
      expect(inputs).toHaveLength(2);
      const radio = await turn("radio");
      expect(radio.content[1]?.mimeType, radio.content[0].text).toBe("audio/mpeg");
      expect((await turn("radio")).content).toEqual(radio.content);
      expect(inputs).toHaveLength(3);
      for (let n = 0; n < 3; n++)
        await call(origin, "/" + gameId + "/act", token, { kind: "wait" });
      const strip = await tool("look", { turnMedia: "strip" });
      expect(inputs.at(-1)?.panels?.map((panel: { turn: number }) => panel.turn)).toEqual([
        1, 2, 3,
      ]);
      expect(strip.content.map((part: { type: string }) => part.type)).toEqual([
        "text",
        "text",
        "image",
        "text",
        "image",
        "text",
        "image",
      ]);
      expect((await turn("strip")).content).toEqual(strip.content.slice(1));
      expect(inputs).toHaveLength(4);
    },
    Date.now,
    factory,
  );
});
