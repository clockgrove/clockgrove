// test-tier: 1
// test-seconds: 24
// test-claim: A fifteen-second factory holds neither the act nor its words, and a subscribed player can collect both original forms without re-rendering.
// test-reason: Real dev world, MCP push, PostgreSQL and factory commands. The hold is required by #3680.
import { setTimeout as delay } from "node:timers/promises";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { eventClient } from "./guest-shared-world.js";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";
import { recordedFactory } from "./recorded-factory.js";

it("keeps both forms of a slow act across a move and sends one ready handle", async ({
  onTestFinished,
}) => {
  const { factory } = recordedFactory({ clips: true });
  const command = factory.mediaCommand;
  const jobs: string[] = [];
  const started = Promise.withResolvers<number>();
  factory.mediaCommand = async (...args) => {
    jobs.push(args[0]);
    started.resolve(performance.now());
    args[2].ready?.();
    await delay(15_000);
    return command(...args);
  };
  await lighthouseWorld(
    "",
    async ({ tool, answers, live, sql, catchUp }) => {
      const { token } = await tool("play_join", {});
      const friend = await tool("play_join", {});
      const parts = () => (JSON.parse(answers.at(-1)!) as Body).content.slice(1);
      const act = await tool("play_act", {
        token,
        action: { kind: "listen" },
        key: "listen",
        turnMedia: "both",
        presents: "both",
      });
      const elapsed = performance.now() - (await started.promise);
      expect(elapsed).toBeLessThanOrEqual(2000);
      expect(act.outcome.text).toBe("You listen. A low hum from the north.");
      expect(act.clip).toMatch(/^turn-[a-f0-9]{32}$/u);
      expect(parts()).toEqual([
        {
          type: "text",
          text: `Your media is still being made, so call play_look with your token and clip "${act.clip}" to collect it.`,
        },
      ]);
      const { client, listen } = eventClient("turn-media");
      await client.connect(new StreamableHTTPClientTransport(new URL(live.origin + "/mcp")));
      onTestFinished(() => client.close());
      const ready = await listen("visitor.media", { token }, "push");
      const collect = (token: string) =>
        tool("play_look", { token, clip: act.clip, presents: "both" });
      expect(await collect(token)).toEqual({ clip: act.clip });
      expect(
        (await tool("play_act", { token, action: { kind: "go", exit: "north" } })).outcome.status,
      ).toBe("committed");
      await ready({ clip: act.clip });
      expect(await collect(friend.token)).toEqual({});
      expect(parts()).toMatchObject([{ type: "text", _meta: { reason: "unavailable" } }]);
      expect(await collect(token)).toEqual({});
      expect(parts()).toEqual([
        expect.objectContaining({ type: "text", text: expect.stringContaining("Lighthouse hall") }),
        { type: "image", mimeType: "image/png", data: expect.stringMatching(/^iVBOR/) },
        expect.objectContaining({ type: "text", text: expect.stringContaining("Lighthouse hall") }),
        { type: "audio", mimeType: "audio/mpeg", data: expect.any(String) },
      ]);
      await sql("UPDATE clockgrove.turn_media SET expires_at=now()");
      expect(await collect(token)).toEqual({});
      expect(parts()).toMatchObject([{ type: "text", _meta: { reason: "unavailable" } }]);
      await catchUp();
      expect(await sql("SELECT count(*) FROM clockgrove.turn_media")).toBe("0");
      expect(jobs.toSorted()).toEqual(["draw", "sound"]);
    },
    { hum: true, factory },
  );
});
