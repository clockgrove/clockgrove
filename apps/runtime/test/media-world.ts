import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { type IncomingMessage, request } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { json } from "node:stream/consumers";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { onTestFinished } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import {
  type LocalDatabaseFixture,
  type LocalWorldOptions,
  type LocalWorldReady,
  runLocalWorld,
} from "../local/world.js";
import { sweepPlayerMedia } from "../src/expired-media.js";
import { eventClient } from "./guest-shared-world.js";
import type { standInMedia } from "./player-media-stand-in.js";
import { withClient } from "./world-fixture.js";

const VISITORS = "policies/visitors.json";
export type Body = Record<string, unknown>;

/** The shared lighthouse with its visitor policy changed by `edit`. */
export async function lighthousePack(edit: object): Promise<string> {
  const pack = await mkdtemp(path.join(tmpdir(), "media-world-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const source = path.resolve(
    import.meta.dirname,
    "../../../examples/world-packs/shared-lighthouse",
  );
  await cp(source, pack, { recursive: true });
  const file = path.join(pack, "resources", VISITORS);
  const policy = decodeResource(await readFile(file), VISITORS) as Body;
  const bytes = encodeResource({ ...policy, ...edit });
  await writeFile(file, bytes);
  const manifest = JSON.parse(await readFile(path.join(pack, "manifest.json"), "utf8"));
  manifest.policies.find((entry: { path: string }) => entry.path === VISITORS).sha256 = createHash(
    "sha256",
  )
    .update(bytes)
    .digest("hex");
  await writeFile(path.join(pack, "manifest.json"), JSON.stringify(manifest));
  return pack;
}

export interface MediaWorld {
  cleanup(): Promise<void>;
  readonly live: LocalWorldReady;

  readonly logs: readonly string[];
  readonly withSqlClient: <T>(operation: Parameters<typeof withClient<T>>[1]) => Promise<T>;
  readonly sql: (query: string) => Promise<string>;
  /** An app that speaks only /mcp, signed in as `credential` or, without one, a guest's. */
  readonly app: (credential?: string) => Promise<{
    tool: (name: string, args: Body) => Promise<{ error: boolean; value: Body }>;
    tools: () => Promise<{ name: string; _meta?: Body | undefined }[]>;
  }>;
  /** A media route over HTTP, as whoever holds `credential`. */
  readonly media: (credential: string, route: string, body?: Body) => Promise<Answer>;
  /** Posts a file over HTTP, into the world's own scope or another. */
  readonly send: (
    credential: string | undefined,
    file: string | ReadableStream<Uint8Array>,
    query?: Record<string, string>,
  ) => Promise<Answer>;
}
export type Answer = { status: number; body: Body };

/**
 * A connection that still reads after a write fails. A server may answer and close while a file is
 * on its way: the next write then fails, and Node would drop the answer waiting to be read. Here the
 * failed write is left unfinished, and reading ends the connection.
 */
class AnsweredSocket extends Socket {
  override _write(...[chunk, encoding, done]: Parameters<Socket["_write"]>) {
    super._write(chunk, encoding, (error) => error || done());
  }
  override _writev(...[chunks, done]: Parameters<NonNullable<Socket["_writev"]>>) {
    super._writev?.(chunks, (error) => error || done());
  }
}

/** Posts to the world; what is left of a streamed body once it answered is never sent. */
export async function exchange(url: string, init: RequestInit): Promise<Answer> {
  const { hostname, port } = new URL(url);
  const sending = request(url, {
    method: "POST",
    headers: init.headers as Record<string, string>,
    createConnection: () => new AnsweredSocket().connect(Number(port), hostname),
  });
  // The connection may fail once more after its answer was read.
  sending.on("error", () => {});
  const file = init.body as string | Parameters<typeof Readable.fromWeb>[0];
  const streamed = typeof file === "string" ? undefined : Readable.fromWeb(file);
  try {
    const answered = once(sending, "response");
    if (streamed) streamed.pipe(sending);
    else sending.end(file);
    const [response] = (await answered) as [IncomingMessage];
    return { status: response.statusCode!, body: (await json(response)) as Body };
  } catch (cause) {
    if ((cause as { code?: string }).code !== "ECONNRESET") throw cause;
    throw new Error("the server closed the connection without a whole answer", { cause });
  } finally {
    streamed?.destroy();
    sending.destroy();
  }
}

/** A real dev:world (PostgreSQL, workerd, HTTP and /mcp) with a recorded check slot, for one journey. */
export async function mediaWorld(
  uploads: Awaited<ReturnType<typeof standInMedia>>,
  bringing: object,
  journey: (world: MediaWorld) => Promise<void>,
  options: Partial<LocalWorldOptions> = {},
  mobility?: object,
  transport?: (source: LocalDatabaseFixture) => LocalDatabaseFixture,
): Promise<void> {
  const pack = await lighthousePack({ bringing, ...(mobility && { mobility }) });
  const games = await mkdtemp(path.join(tmpdir(), "media-world-games-"));
  onTestFinished(() => rm(games, { recursive: true, force: true }));
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const logs: string[] = [];
    const stop = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<LocalWorldReady>();
    const running = runLocalWorld(
      {
        database: {
          fixture: transport?.(fixture) ?? fixture,
          mode: "provision",
          ...(transport && { manualReactions: true, manualPlayHints: true }),
        },
        pack,
        port: 0,
        sessionMs: 5 * 60_000,
        guestDirectory: games,
        onRuntimeLog: (line) => logs.push(line),
        playerMedia: uploads.playerMedia,
        ...options,
      },
      ready.resolve,
      stop.promise,
    );
    try {
      const live = await Promise.race([ready.promise, running]);
      if (!live) throw new Error("dev:world stopped before ready");

      const ask = async (credential: string | undefined, route: string, init: RequestInit) => {
        return exchange(`${live.origin}/v1/runtime/media/${route}`, {
          ...init,
          headers: { ...(credential !== undefined && { authorization: `Bearer ${credential}` }) },
        });
      };
      await journey({
        async cleanup() {
          await sweepPlayerMedia(
            (run) => withClient(fixture.environment, run),
            uploads.playerMedia.bucket,
          );
        },
        live,
        logs,

        withSqlClient: (operation) => withClient(fixture.environment, operation),
        sql: async (query) =>
          (await database.psqlQuery(fixture.tools, fixture.environment, query)).trim(),
        async app(credential) {
          const { client } = eventClient("media-app");
          const headers = { authorization: `Bearer ${credential}` };
          await client.connect(
            new StreamableHTTPClientTransport(new URL(`${live.origin}/mcp`), {
              ...(credential !== undefined && { requestInit: { headers } }),
            }),
          );
          onTestFinished(() => client.close());
          return {
            async tool(name, args) {
              const result = await client.callTool({ name, arguments: args });
              const { text } = (result.content as { text: string }[])[0]!;
              return { error: result.isError === true, value: JSON.parse(text) as Body };
            },
            tools: async () => (await client.listTools()).tools,
          };
        },
        media: (credential, route, body = {}) =>
          ask(credential, route, {
            body: JSON.stringify({ version: 1, ...live.scope, ...body }),
          }),
        send(credential, file, query = {}) {
          const { tenantId, worldId, timelineId, spaceId } = live.scope as Record<string, string>;
          const fields = { version: "1", tenantId, worldId, timelineId, spaceId, kind: "photo" };
          const asked = new URLSearchParams({ ...fields, ...query } as Record<string, string>);
          const init = { body: file, duplex: "half" } as RequestInit;
          return ask(credential, `send?${asked}`, init);
        },
      });
    } finally {
      stop.resolve();
      await running;
    }
  });
}
