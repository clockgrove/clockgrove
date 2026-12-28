import { join } from "node:path";
import { expect } from "vitest";
import { type LocalWorldOptions, type LocalWorldReady, runLocalWorld } from "../local/world.js";

export const browser = "https://play.example";

export async function serve<T>(
  pack: string,
  play: (line: LocalWorldReady) => Promise<T>,
  privateGameNow = Date.now,
  gateway?: {
    gatewayOrigin?: string;
    spendCapMicrousd: number;
    mediaFactory?: LocalWorldOptions["mediaFactory"];
    mediaCommand?: LocalWorldOptions["mediaCommand"];
  },
  /** Empty: the world runs with models off. */
  gatewayKey = "fixture-gateway-key",
) {
  const stop = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<LocalWorldReady>();
  const running = runLocalWorld(
    {
      pack,
      clientOrigins: [browser],
      privateGameDirectory: join(pack, "state"),
      privateGameNow,
      spendCapMicrousd: 10_000,
      ...gateway,
      port: 0,
      sessionMs: 5 * 60_000,
    },
    ready.resolve,
    stop.promise,
    gatewayKey,
  );
  try {
    return await play(
      await Promise.race([
        ready.promise,
        running.then(() => {
          throw new Error("Stopped before ready");
        }),
      ]),
    );
  } finally {
    stop.resolve();
    await running;
  }
}

export async function call(
  origin: string,
  path: string,
  token?: string,
  body?: object,
  status = 200,
) {
  const response = await fetch(`${origin}/v1/private-games${path}`, {
    method: body ? "POST" : "GET",
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  expect(response.status).toBe(status);
  return JSON.parse(await response.text());
}
