import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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
import { eventClient } from "./guest-shared-world.js";
import type { standInDesk } from "./media-desk-stand-in.js";

const VISITORS = "policies/visitors.json";
export type Body = Record<string, unknown>;

/** The shared lighthouse, whose visitors may bring what `bringing` says. */
async function lighthouse(bringing: object): Promise<string> {
  const pack = await mkdtemp(path.join(tmpdir(), "media-world-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const source = path.resolve(
    import.meta.dirname,
    "../../../examples/world-packs/shared-lighthouse",
  );
  await cp(source, pack, { recursive: true });
  const file = path.join(pack, "resources", VISITORS);
  const policy = decodeResource(await readFile(file), VISITORS) as Body;
  const bytes = encodeResource({ ...policy, bringing });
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
  readonly live: LocalWorldReady;
  /** The world's name to the desk: the local origin and a digest of its tenant and world ids. */
  readonly name: string;
  readonly logs: readonly string[];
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

/** Posts to the world; what is left of a streamed body once it answered is never sent. */
export async function exchange(url: string, init: RequestInit): Promise<Answer> {
  const answered = new AbortController();
  const { signal } = answered;
  try {
    const response = await fetch(url, { method: "POST", ...init, signal });
    return { status: response.status, body: (await response.json()) as Body };
  } finally {
    answered.abort();
  }
}

/** A real dev:world (PostgreSQL, workerd, HTTP and /mcp) with a stand-in desk, for one journey. */
export async function mediaWorld(
  desk: Awaited<ReturnType<typeof standInDesk>>,
  bringing: object,
  journey: (world: MediaWorld) => Promise<void>,
  options: Partial<LocalWorldOptions> = {},
): Promise<void> {
  const pack = await lighthouse(bringing);
  const games = await mkdtemp(path.join(tmpdir(), "media-world-games-"));
  onTestFinished(() => rm(games, { recursive: true, force: true }));
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const logs: string[] = [];
    const stop = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<LocalWorldReady>();
    const running = runLocalWorld(
      {
        database: { fixture, mode: "provision" },
        pack,
        port: 0,
        sessionMs: 5 * 60_000,
        privateGameDirectory: games,
        onRuntimeLog: (line) => logs.push(line),
        mediaDesk: {
          desk: JSON.parse(desk.settings.MEDIA_DESK),
          signingKey: JSON.parse(desk.settings.MEDIA_DESK_SIGNING_JWK),
        },
        ...options,
      },
      ready.resolve,
      stop.promise,
    );
    try {
      const live = await Promise.race([ready.promise, running]);
      if (!live) throw new Error("dev:world stopped before ready");
      const { tenantId, worldId } = live.scope;
      const digest = createHash("sha256").update(`${tenantId}\0${worldId}`).digest("hex");
      const ask = async (credential: string | undefined, route: string, init: RequestInit) => {
        return exchange(`${live.origin}/v1/runtime/media/${route}`, {
          ...init,
          headers: { ...(credential !== undefined && { authorization: `Bearer ${credential}` }) },
        });
      };
      await journey({
        live,
        logs,
        name: `clockgrove-local#world-${digest}`,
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
