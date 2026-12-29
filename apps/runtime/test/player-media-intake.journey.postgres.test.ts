// test-tier: 0
// test-seconds: 16
// test-claim: The check command's clean recording, words, sender and charge commit together in the world.

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { capBringing, decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local command fixtures have no declarations.
import { command, file } from "../../media-factory/test/fixture.mjs";
import { sweepPlayerMedia } from "../src/expired-media.js";
import {
  answerMedia,
  mediaNotice,
  type PlayerMediaPort,
  PostgreSqlMediaItems,
  PostgreSqlMediaUploads,
} from "../src/player-media.js";
import { playerMediaStore } from "../src/player-media-store.js";
import type { RuntimeScope } from "../src/types.js";
import { worldMediaStore } from "../src/world-media-store.js";
import { startPrivateWorld } from "./private-world-fixture.js";
import { withClient } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

// Run the real codec, filters and accounting. Only paid providers are recorded.
async function run(request: Request) {
  const task = promisify(execFile)(command, ["check"], {
    encoding: "buffer",
    signal: request.signal,
    env: {
      PATH: process.env.PATH,
      NODE_OPTIONS:
        "--import=" + new URL("../../media-factory/test/preload.mjs", import.meta.url).href,
      RECORDING: "clear",
      AI_GATEWAY_API_KEY: randomUUID(),
    },
  });
  const [{ stdout }] = await Promise.all([
    task,
    pipeline(
      Readable.fromWeb(request.body as import("node:stream/web").ReadableStream<Uint8Array>),
      task.child.stdin!,
    ),
  ]);
  return new Response(new Uint8Array(stdout));
}

it("keeps only the checked recording and charges the governing world's media allowance", async () => {
  await runNativeWorldOwnerJourney("fixture/reference", async (owner) => {
    const { scope: raw } = await startPrivateWorld(owner);
    const scope = decodeBrowserScope(raw) as RuntimeScope;
    const authorization = {
      tenantId: scope.tenantId,
      principalId: decodeOpaqueId("principal-outsider", "PrincipalId"),
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
    } as const;
    const connect = <T>(fn: (client: PostgreSqlClient) => Promise<T>) =>
      withClient(owner.fixture.environment, fn);
    const root = await mkdtemp(join(tmpdir(), "player-intake-"));
    const directory = join(root, "player-media");
    const limits = { perVisitor: 5, worldTotal: 5 };
    const allowanceMicrousd = 4660;
    const store = playerMediaStore(connect, scope, allowanceMicrousd);
    const source: Buffer = file("voice-memo.m4a");
    let starts = 0;
    async function send(
      keep: "file" | "words",
      bytes: Buffer,
      revoked: boolean | "lowered" = false,
      failure?: "busy" | "short" | "missing" | "lost",
      loseAnswer = false,
    ) {
      const context = { principalId: authorization.principalId } as TrustedExecutionContext;
      const view = (level: "full" | "words") =>
        capBringing(
          {
            level,
            search: "room",
            filters: { violence: false, hate: false, badLanguage: null },
            recording: { ...limits, becomes: "a tape", needsPlayer: true },
          },
          undefined,
        );
      let current: ReturnType<typeof view> | undefined = view(keep === "file" ? "full" : "words");
      const port: PlayerMediaPort = {
        mode: async () => "invited",
        bringing: async () => current,
        uploads: (run) => connect((client) => run(new PostgreSqlMediaUploads(client))),
        items: (run) => connect((client) => run(new PostgreSqlMediaItems(client))),
        intake: {
          connect,
          allowanceMicrousd: loseAnswer ? 10000 : allowanceMicrousd,
          limitMicrousd: failure === "lost" ? 2170 : 3000,
          slot() {
            if (failure === "missing") throw new Error("No check container");
            if (!failure) starts++;
            return {
              async fetch(request) {
                if (failure === "busy") {
                  const reader = request.body!.getReader();
                  await reader.read(); // Policy header
                  void reader.read(); // The transport is waiting for the first file bytes.
                  return new Response(null, { status: 503 });
                }
                if (failure) {
                  await request.arrayBuffer();
                  throw new Error("Missing reply");
                }
                const reply = await run(request);
                if (revoked) current = revoked === "lowered" ? view("words") : undefined;
                return reply;
              },
            };
          },
          providers: {
            judge: { model: "recorded", input: 1, output: 2 },
            transcribe: "deepgram/nova-3",
            billing: { kind: "duration", microusdPerMinute: 1000 },
          },
          bucket: {
            async get(key) {
              return {
                arrayBuffer: async () => new Uint8Array(await readFile(join(root, key))).buffer,
              };
            },
            async delete(key) {
              await rm(join(root, key), { force: true });
            },
            async put(key, value, options) {
              expect(options).toEqual({
                sha256: createHash("sha256").update(value).digest("hex"),
                httpMetadata: { contentType: "audio/mp4" },
              });
              await writeFile(join(root, key), value);
            },
          },
        },
      };
      const agree = (await mediaNotice(current)).version;
      expect(
        (await answerMedia(port, "consent", { scope, agree }, context, authorization)).status,
      ).toBe(200);
      const result = await answerMedia(
        port,
        "send",
        { scope, kind: "sound" },
        context,
        authorization,
        {
          body:
            failure === "busy"
              ? new ReadableStream<Uint8Array>()
              : new Blob([new Uint8Array(bytes)]).stream(),
          length: String(bytes.length + (failure === "short" ? 1 : 0)),
        },
      );
      expect(result.status).toBe(200);
      const upload = (result.body.upload as { uploadId: string }).uploadId;
      if (loseAnswer) {
        // No collect. Ignore even the upload id from send and recover it through status.
        const status = await answerMedia(port, "status", { scope }, context, authorization);
        const [recent] = status.body.uploads as { uploadId: string; item: string }[];
        const { uploadId, item } = recent!;
        expect(
          await owner.sql(
            `SELECT extract(epoch FROM collect_by-recorded_at)::int FROM clockgrove.media_items WHERE item_id='${item}'`,
          ),
        ).toBe("86400");
        await sweepPlayerMedia(connect, port.intake.bucket);
        expect(await readdir(directory)).toContain(item);
        await owner.sql(
          `UPDATE clockgrove.media_items SET collect_by=now() WHERE item_id='${item}'`,
        );
        const late = () =>
          answerMedia(port, "collect", { scope, uploadId }, context, authorization);
        expect((await late()).status).toBe(404);
        await sweepPlayerMedia(connect, port.intake.bucket);
        expect((await late()).status).toBe(404);
        expect(
          await owner.sql(
            `SELECT state FROM clockgrove.media_items WHERE item_id='${item}' AND words IS NULL AND times IS NULL`,
          ),
        ).toBe("erased");
        expect(await readdir(directory)).not.toContain(item);
        return { item, uploadId, state: "passed" as const, appealToken: undefined };
      }
      const collected = await answerMedia(
        port,
        "collect",
        { scope, uploadId: upload },
        context,
        authorization,
      );
      expect(collected.body.upload).toEqual(result.body.upload);
      const row = await connect((client) =>
        new PostgreSqlMediaUploads(client).find(authorization, scope, upload),
      );
      return { ...row, appealToken: result.body.appealToken };
    }
    try {
      await mkdir(directory);
      for (const failure of ["short", "missing", "busy"] as const) {
        expect(await send("file", source, false, failure)).toMatchObject({
          outcome: "unreachable",
        });
        expect((await store.report()).chargedMicrousd).toBe(0);
      }
      const refusal = await send("file", Buffer.from("not an audio recording"));
      expect(refusal).toMatchObject({ state: "refused", outcome: "unsupported-type" });
      expect(await readdir(directory)).toEqual([]);
      const kept = await send("file", source);
      expect(kept.state).toBe("passed");
      const id = kept.item!;
      expect(await readdir(directory)).toEqual([id]);
      const clean = await readFile(join(directory, id));
      expect(clean.includes("ftyp")).toBe(true);
      expect(clean.equals(source)).toBe(false);
      const words = "Meet me by the old mill when the bell rings.";
      const find = (item: string, principalId = authorization.principalId) =>
        connect((client) =>
          new PostgreSqlMediaItems(client).find({ ...authorization, principalId }, scope, item),
        );
      expect(await find(id)).toMatchObject({ words, state: "kept", kind: "sound" });
      expect(await find(id, decodeOpaqueId("principal-runtime", "PrincipalId"))).toBeUndefined();
      const transcript = await send("file", source, "lowered");
      expect(await find(transcript.item!)).toMatchObject({ words, state: "words" });
      expect(await send("file", source, true)).toMatchObject({
        state: "refused",
        outcome: "not-allowed",
      });
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.player_media_checks WHERE state IN ('file','words')",
        ),
      ).toBe("2");
      expect(await send("file", source)).toMatchObject({ state: "refused", outcome: "budget" });
      expect(starts).toBe(4);
      expect(await readdir(directory)).toEqual([id]);
      expect(await store.report()).toMatchObject({
        chargedMicrousd: 2490,
        counts: { held: 7, "check-failed": 3, passed: 3, "unsupported-type": 1 },
      });
      expect(
        await worldMediaStore(
          connect,
          owner.scope,
          allowanceMicrousd,
        )(
          {
            holder: "bob",
            medium: "picture",
            moment: "dawn",
            automatic: false,
            limitMicrousd: 2171,
            allowed: async () => true,
          },
          async () => {
            throw new Error("unexpected dispatch");
          },
        ),
      ).toEqual({ status: "spent" });
      expect(await send("file", source, false, "lost")).toMatchObject({ outcome: "unreachable" });
      expect((await store.report()).chargedMicrousd).toBe(allowanceMicrousd);
      await send("file", source, false, undefined, true);
      expect(await readdir(directory)).toEqual([id]);
      expect(
        await owner.sql("SELECT count(*) FROM clockgrove.media_items WHERE collect_by IS NOT NULL"),
      ).toBe("0");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
