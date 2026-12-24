import path from "node:path";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { type LocalDatabaseFixture, type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { eventClient } from "./guest-shared-world.js";

export const wickerfold = path.resolve(import.meta.dirname, "../../../worlds/wickerfold");
export const HOUR = 3_600_000;
export const STILE = "wick.plot-green-1";
export const HAWTHORN = "wick.plot-green-2";

/** Serves `pack` on `fixture` for `play`, then stops it. */
export function serving(
  fixture: LocalDatabaseFixture,
  workerScript: Promise<string>,
  pack: string,
  privateGameDirectory: string,
  refereeScript: NonNullable<Parameters<typeof runLocalWorld>[0]["refereeScript"]> = {},
) {
  return async <T>(
    mode: "provision" | "resume",
    play: (world: LocalWorldReady, call: Call) => Promise<T>,
  ) => {
    const stop = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<LocalWorldReady>();
    const running = runLocalWorld(
      {
        database: { fixture, mode },
        workerScript,
        pack,
        privateGameDirectory,
        refereeScript,
        reuseSessions: true,
        port: 0,
        sessionMs: 5 * 60_000,
      },
      ready.resolve,
      stop.promise,
      "",
    );
    const { client } = eventClient("guest");
    try {
      const world = await Promise.race([
        ready.promise,
        running.then(() => {
          throw new Error("Stopped before ready");
        }),
      ]);
      await client.connect(new StreamableHTTPClientTransport(new URL(`${world.origin}/mcp`)));
      const call: Call = async (name, args = {}) => {
        const result = await client.callTool({ name, arguments: args });
        const { text } = (result.content as { text: string }[])[0]!;
        return { error: result.isError === true, value: JSON.parse(text) };
      };
      return await play(world, call);
    } finally {
      await client.close();
      stop.resolve();
      await running;
    }
  };
}

export type Call = (
  name: string,
  args?: Record<string, unknown>,
) => Promise<{ error: boolean; value: any }>;
