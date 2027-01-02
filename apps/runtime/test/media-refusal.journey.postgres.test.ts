// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 9
// test-claim: Recorded gateway refusals release the world's hold, guide only the owner and pause paid work until a successful probe.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { decodeBrowserScope } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { type WorldMedia, worldTurn } from "../src/world-media.js";
import { worldMediaStore } from "../src/world-media-store.js";
import { holdMediaTime } from "./media-time.js";
import { art, recordedFactory } from "./recorded-factory.js";
import { withClient } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

// Run the real command before the interactive deadline, then replay its bytes at the service boundary.
async function refused(input: Buffer, status: number) {
  const error =
    status === 402
      ? {
          message:
            "AI Gateway requires a positive credit balance for all requests (including BYOK requests). …",
          type: "insufficient_funds",
        }
      : { message: "private@example.invalid raw provider reply" };
  const preload =
    "globalThis.fetch = async () => Response.json(" +
    JSON.stringify({ error }) +
    ",{status:" +
    status +
    "})";
  const command = promisify(execFile)(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(preload),
      fileURLToPath(new URL("../../media-factory/clockgrove-media", import.meta.url)),
      "paint",
    ],
    { env: { AI_GATEWAY_API_KEY: randomUUID() }, encoding: "buffer" },
  );
  command.child.stdin!.end(input);
  return (await command).stdout;
}

it("shows drawings, restricts guidance to the owner and resumes after one probe", async () => {
  holdMediaTime();
  const mediaOwner = randomUUID();
  const { factory } = recordedFactory({ readings: [art.readings.board, art.readings.cave] });
  const { paid } = factory.mediaFactory;
  const answer = art.cave[0];
  const input = Buffer.from(
    JSON.stringify({ answer, format: "png", living: true, ...paid }) + "\n",
  );
  const frames: Buffer[] = await Promise.all(
    [429, 402, 403].map((status) => refused(input, status)),
  );
  frames.push(
    await factory.mediaCommand("paint", input, {
      gatewayKey: randomUUID(),
      signal: new AbortController().signal,
    }),
  );
  await runNativeWorldOwnerJourney(
    "fixture/reference",
    async (owner) => {
      const { sql } = owner;
      const scope = decodeBrowserScope(owner.scope);
      const report = async () => {
        const reply = await owner.request(
          "/v1/runtime/media/owner",
          { version: 1, op: "report" },
          mediaOwner,
        );
        expect(reply.status).toBe(200);
        return reply.body;
      };
      let calls = 0;
      const media: WorldMedia = {
        settings: { paid },
        store: (target) =>
          worldMediaStore((run) => withClient(owner.fixture.environment, run), target, 100000),
        retain: (start) => start(),
        service: {
          async fetch(url, init) {
            if (String(url).endsWith("/draw")) {
              const draw = await factory.mediaCommand("draw", Buffer.from(String(init?.body)), {
                signal: new AbortController().signal,
              });
              return new Response(new Uint8Array(draw));
            }
            return new Response(new Uint8Array(frames[calls++]!));
          },
        },
      };
      const ask = async (holder = "alice") =>
        (
          await worldTurn(
            media,
            {
              scope,
              holder,
              answer,
              grant: async () => ({ allowed: ["picture"], granted: ["picture"] }),
              presents: "pictures",
              automatic: false,
              story: async () => [],
            },
            "painting",
          )
        ).content;
      const drawing = async (reason: string, sentence: string) => {
        const content = await ask();
        expect(content[0]).toEqual({
          type: "text",
          text: "Painting unavailable. " + sentence,
          _meta: { reason },
        });
        expect(content).toContainEqual(
          expect.objectContaining({ type: "image", mimeType: "image/png" }),
        );
        expect(
          content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join(" "),
        ).not.toMatch(/credit|key|provider|gateway|rate limit|budget|private@|Vercel|money/i);
      };
      await drawing("unavailable", "It isn't available just now.");
      expect(await report()).toMatchObject({
        chargedMicrousd: 0,
        makingFailure: "rate",
        providerRefusal:
          "Vercel AI Gateway reached its rate limit. Wait a while before trying again.",
      });
      for (const [count, cause, message] of [
        [2, "credit", "Vercel AI Gateway has no credit. Add credit to resume making media."],
        [3, "key", "Vercel AI Gateway refused the key. Check its permissions or replace it."],
      ] as const) {
        if (cause === "credit")
          await drawing("depleted", "There are none left for now. Try again later.");
        else await drawing("not-configured", "This world hasn't set it up yet.");
        expect(await report()).toMatchObject({
          chargedMicrousd: 0,
          makingFailure: cause,
          providerRefusal: message,
        });
        await drawing("unavailable", "It isn't available just now.");
        expect(calls).toBe(count);
        expect(
          await media.store(scope)(
            {
              holder: "bob",
              medium: "sound",
              moment: "radio",
              automatic: true,
              limitMicrousd: 100000,
              allowed: async () => true,
            },
            async () => {
              throw new Error("unexpected submission");
            },
          ),
        ).toEqual({ status: "paused" });
        await sql(
          "UPDATE clockgrove.rerun_budgets SET media_retry_at=now()-interval '1 second' WHERE purpose='media'",
        );
      }
      const painted = await ask("bob");
      expect(painted[1]?.type).toBe("image");
      expect(calls).toBe(4);
      expect(await report()).toMatchObject({ chargedMicrousd: 44000 });
      expect(await report()).not.toHaveProperty("providerRefusal");
      expect(await report()).not.toHaveProperty("makingFailure");
      expect((await ask())[1]).toEqual(painted[1]);
      expect(calls).toBe(4);

      const radio = {
        holder: "bob",
        medium: "sound" as const,
        moment: "radio",
        automatic: false,
        limitMicrousd: 10000,
        allowed: async () => true,
      };
      const store = media.store(scope);
      const failure = { status: "failed", cause: "timeout" };
      expect(await store(radio, async () => ({ spentMicrousd: 0, cause: "timeout" }))).toEqual(
        failure,
      );
      expect(await report()).toMatchObject({ makingFailure: "timeout" });
      expect(
        await store({ ...radio, collect: true }, async () => {
          throw new Error("collection must not submit again");
        }),
      ).toEqual(failure);
    },
    { mediaOwner },
  );
});
