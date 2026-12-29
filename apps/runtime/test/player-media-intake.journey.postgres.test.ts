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
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local command fixtures have no declarations.
import { command, file } from "../../media-factory/test/fixture.mjs";
import { PostgreSqlMediaItems, PostgreSqlMediaUploads } from "../src/media-desk.js";
import { takePlayerMedia } from "../src/player-media-intake.js";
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
    ) {
      const upload = randomUUID();
      expect(
        await connect((client) =>
          new PostgreSqlMediaUploads(client).issue(
            authorization,
            scope,
            { id: upload, kind: "sound", lifetimeS: 600 },
            limits,
          ),
        ),
      ).toBeUndefined();
      const result = await takePlayerMedia(
        {
          connect,
          allowanceMicrousd,
          limitMicrousd: 3000,
          slot() {
            starts++;
            return { fetch: run };
          },
          providers: {
            judge: { model: "recorded", input: 1, output: 2 },
            transcribe: "deepgram/nova-3",
            billing: { kind: "duration", microusdPerMinute: 1000 },
          },
          bucket: {
            async put(key, value, options) {
              expect(options).toEqual({
                sha256: createHash("sha256").update(value).digest("hex"),
                httpMetadata: { contentType: "audio/mp4" },
              });
              await writeFile(join(root, key), value);
            },
          },
        },
        {
          scope,
          authorization,
          kind: "sound",
          mode: "invited",
          keep,
          upload,
          filters: { violence: false, hate: false, words: null },
          current: async () =>
            revoked === true ? undefined : { keep: revoked === "lowered" ? "words" : keep, limits },
          signal: new AbortController().signal,
          body: new Blob([new Uint8Array(bytes)]).stream(),
        },
      );
      const row = await connect((client) =>
        new PostgreSqlMediaUploads(client).find(authorization, scope, upload),
      );
      return { ...result, ...row };
    }
    try {
      await mkdir(directory);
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
        counts: { held: 4, passed: 3, "unsupported-type": 1 },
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
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
