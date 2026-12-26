import { once } from "node:events";
import { createServer } from "node:http";
import path from "node:path";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { type LocalDatabaseFixture, type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { eventClient } from "./guest-shared-world.js";
import { recordedResponse } from "./referee-scenarios.js";
import { judgeResponse, type Verdicts } from "./reply-judge.js";

export const wickerfold = path.resolve(import.meta.dirname, "../../../worlds/wickerfold");
export const HOUR = 3_600_000;
export const STILE = "wick.plot-green-1";
export const HAWTHORN = "wick.plot-green-2";

/**
 * A loopback model gateway for the growers' Talk turns: `answer` replies from this turn's prompt alone,
 * given what the guest asked and the whole scene with the grower's memories, and `verdict` judges each
 * sentence of the reply. `turns` counts the replies asked of it and `judged` the judge's calls.
 */
export async function growersModel(
  answer: (asked: string, prompt: string) => object | Promise<object>,
  finished: (stop: () => void) => void,
  verdict?: Verdicts,
) {
  const model = { turns: 0, judged: 0, origin: "" };
  const gateway = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    // Only a grower's own words and the judge of them are stubbed; any other judgement asked beside
    // the turn goes unanswered.
    const judged =
      request.url === "/v4/ai/decision-model" ? judgeResponse(body, verdict) : undefined;
    if (judged !== undefined) {
      model.judged += 1;
      response.writeHead(200, { "content-type": "application/json" });
      return void response.end(await judged.text());
    }
    if (request.url !== "/v4/ai/language-model") return void response.writeHead(404).end();
    model.turns += 1;
    // The last message is this turn's; those between are the guest's own history with the grower.
    const { prompt } = JSON.parse(body) as { prompt: unknown[] };
    const turn = JSON.stringify([prompt[0], prompt.at(-1)]);
    const asked = turn.split("Caretaker message:").at(-1)!;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(await recordedResponse(JSON.stringify(await answer(asked, turn))).text());
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  finished(() => void gateway.close());
  model.origin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
  return model;
}

/** Serves `pack` on `fixture` for `play`, then stops it. */
export function serving(
  fixture: LocalDatabaseFixture,
  workerScript: Promise<string>,
  pack: string,
  privateGameDirectory: string,
  /** The loopback model gateway of a test that stubs the model; without one, models are off. */
  gatewayOrigin?: string,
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
        ...(gatewayOrigin !== undefined && { gatewayOrigin, spendCapMicrousd: 100_000_000 }),
      },
      ready.resolve,
      stop.promise,
      gatewayOrigin === undefined ? "" : "fixture-gateway-key",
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
