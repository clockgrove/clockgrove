import { once } from "node:events";
import { createServer } from "node:http";
import path from "node:path";
import { encodeCanonicalNode } from "@clockgrove/contracts";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect } from "vitest";
import {
  type LocalDatabaseFixture,
  type LocalWorldOptions,
  type LocalWorldReady,
  runLocalWorld,
} from "../local/world.js";
import { eventClient, type guestScope, poster } from "./guest-shared-world.js";
import { playerRequest, playerValue } from "./player-request.js";
import { recordedResponse } from "./referee-scenarios.js";
import { judgeResponse, type Verdicts } from "./reply-judge.js";

export const wickerfold = path.resolve(import.meta.dirname, "../../../worlds/wickerfold");
export const HOUR = 3_600_000;
export const STILE = "wick.plot-green-1";
export const HAWTHORN = "wick.plot-green-2";

export function advanceWickerfold(world: LocalWorldReady) {
  return async (throughMs: number) => {
    for (;;) {
      const response = await fetch(world.clock.advance, {
        method: "POST",
        headers: {
          authorization: `Bearer ${world.owner.credential}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ...world.scope, throughMs }),
      });
      const result = (await response.json()) as { complete: boolean };
      if (result.complete === false) continue;
      expect(result).toMatchObject({ complete: true });
      return;
    }
  };
}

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

/** The scene and policy precede the single-line context in the block after the catalog. */
export function growerContext(prompt: string) {
  const [, { content }] = JSON.parse(prompt) as [unknown, { content: { text: string }[] }];
  const line = content[1]!.text
    .split("\n")
    .find(
      (part) =>
        part.startsWith("{") &&
        part.includes('"promptVersion":') &&
        part.includes('"manifestHash":'),
    );
  if (!line) throw new Error("Missing assembled Talk context");
  return JSON.parse(line) as {
    untrusted: { key?: string; recallKey?: string; text: string }[];
  };
}

/** Serves `pack` on `fixture` for `play`, then stops it. */
export function serving(
  fixture: LocalDatabaseFixture,
  workerScript: Promise<string>,
  pack: string,
  guestDirectory: string,
  /** The loopback model gateway of a test that stubs the model; without one, models are off. */
  gatewayOrigin?: string,
  refereeScript: NonNullable<Parameters<typeof runLocalWorld>[0]["refereeScript"]> = {},
  options: Omit<
    NonNullable<Parameters<typeof runLocalWorld>[0]["database"]>,
    "fixture" | "mode"
  > = {},
  media: Pick<LocalWorldOptions, "mediaFactory" | "mediaCommand" | "playerMedia"> = {},
) {
  return async <T>(
    mode: "provision" | "resume",
    play: (
      world: LocalWorldReady & { expectedCitation(id: string): string },
      call: Call,
    ) => Promise<T>,
  ) => {
    const stop = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<LocalWorldReady>();
    let citation!: (id: string) => string;
    const running = runLocalWorld(
      {
        onGuestFixture: (guest) => {
          citation = guest.expectedCitation;
        },
        database: { ...options, fixture, mode },
        workerScript,
        pack,
        guestDirectory,
        refereeScript,
        reuseSessions: true,
        port: 0,
        // The longest journey allows itself 15 minutes; the world stops when its session ends.
        sessionMs: 15 * 60_000,
        ...media,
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
        const result = await client.callTool(playerRequest(name, args));
        const { text } = (result.content as { text: string }[])[0]!;
        const content = (result.content as { text: string }[]).slice(1).map(({ text }) => text);
        return { error: result.isError === true, value: playerValue(name, text), content };
      };
      return await play({ ...world, expectedCitation: citation }, call);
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
) => Promise<{ error: boolean; value: any; content: string[] }>;

/** The world's owner starts its clock, which then runs on its own, or stops it. */
export function controlClock(
  world: LocalWorldReady,
  scope: Awaited<ReturnType<typeof guestScope>>,
  type: "ResumeWorld" | "PauseWorld",
): Promise<Response> {
  const commandId = crypto.randomUUID();
  const { spaceId: _space, ...target } = scope as typeof world.scope;
  const command = {
    schemaVersion: 1,
    commandId,
    type,
    target: { version: 1, ...target, kind: "world", id: target.worldId },
    expected: {},
    issuedAt: new Date().toISOString(),
    context: { version: 1, correlationId: commandId, requestId: commandId },
    attribution: { effectiveActorId: world.owner.principalId, causalRootActionId: commandId },
    payload: { schemaVersion: 1 },
  };
  const [routingEpoch, authorityEpoch] = ["1", "1"];
  const resume = { schemaVersion: 1, ...scope, routingEpoch, authorityEpoch };
  return poster(world.origin)(
    "/v1/runtime/commands",
    { ...resume, command: encodeCanonicalNode(command) },
    world.owner.credential,
  );
}

/** What came of an act: at once, or once it no longer waits for the player's earlier one. */
export async function settled(call: Call, token: string, outcome: any): Promise<any> {
  // An act of a minute keeps the next one waiting that long.
  const deadline = Date.now() + 90_000;
  for (let now = outcome; ; ) {
    if (now.status !== "waiting" || Date.now() > deadline) return now;
    // It says how soon it can start; asking all the while would spend the guest's own requests.
    const wait = Math.min(Math.max(now.startsInMs ?? 0, 1000), 60_000);
    await new Promise((resolve) => setTimeout(resolve, wait));
    const { look } = (await call("wait", { token })).value;
    now = look.acts.find(({ id }: { id: string }) => id === outcome.id);
  }
}
