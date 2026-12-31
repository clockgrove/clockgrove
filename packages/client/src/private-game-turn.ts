import { type PrivateGameAction, PrivateGameClient } from "./private-games.js";
import type { TurnAnswer } from "./turn-answer.js";
import { refusalFrom } from "./world-client.js";

interface Usage {
  readonly servedModel: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number | null;
  readonly latencyMs: number;
  readonly firstTextMs: number | null;
}

interface ModelRequest<T> {
  readonly feature: string;
  readonly requestedModel: string;
  readonly privacyClass: "conversation" | "private_cognition";
  readonly request: string | object;
  readonly execute: (text: string) => Promise<Usage & { readonly value: T }>;
}

export type PrivateGameModelCall = <T>(request: ModelRequest<T>) => Promise<T>;

export interface PrivateGameTurn {
  readonly origin: string;
  readonly gameId: string;
  readonly token: string;
  readonly note: {
    readonly tool: string;
    readonly app: string;
    readonly version: string;
    readonly words: string;
  };
  readonly decide: (call: PrivateGameModelCall) => Promise<PrivateGameAction>;
  readonly answer: (answer: TurnAnswer, call: PrivateGameModelCall) => Promise<string>;
  readonly fetch?: typeof globalThis.fetch;
}

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;

/** Await each model in order. Its adapter receives exactly the text retained for inspection. */
export async function playPrivateGameTurn(
  turn: PrivateGameTurn,
): Promise<{ answer: TurnAnswer; text: string }> {
  const { origin, gameId, token, fetch = globalThis.fetch } = turn;
  const { tool, app, version, words } = turn.note;
  if (!tool.trim() || !app.trim() || !version.trim() || typeof words !== "string" || !token.trim())
    throw new Error("Invalid private game note or token");
  const note = encoder.encode(JSON.stringify({ tool, app, version, words }));
  if (note.length > 8192 || !gameId || gameId === "." || gameId === "..")
    throw new Error("Invalid private game turn");
  const header = btoa(String.fromCharCode(...note))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
  const calls = new URL(`/v1/private-games/${encodeURIComponent(gameId)}/calls`, origin);
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const started = performance.now();
  const modelCalls: object[] = [];
  // Reserve the outer JSON fields, then room per call for token counters, timing and model names.
  let remaining = 1024 * 1024 - 1024;
  let pending: Promise<void> | undefined;
  let closed = false;
  const call: PrivateGameModelCall = async ({
    feature,
    requestedModel,
    privacyClass,
    request,
    execute,
  }) => {
    if (pending || closed) throw new Error("Private game model unavailable");
    const text = typeof request === "string" ? request : JSON.stringify(request);
    const input = { privacyClass, text };
    const receipt = { feature, requestedModel, input };
    const size = bytes(JSON.stringify(receipt)) + 4096;
    if (
      (privacyClass !== "conversation" && privacyClass !== "private_cognition") ||
      size > remaining ||
      !text?.trim() ||
      !feature.trim() ||
      !requestedModel.trim()
    )
      throw new Error("Invalid private game model request");
    remaining -= size;
    const finished = Promise.withResolvers<void>();
    pending = finished.promise;
    const start = performance.now();
    try {
      const { value, servedModel, inputTokens, outputTokens, costUsd, latencyMs, firstTextMs } =
        await execute(text);
      const completed = {
        ...receipt,
        servedModel,
        inputTokens,
        outputTokens,
        costUsd,
        latencyMs,
        firstTextMs,
      };
      if (
        !servedModel.trim() ||
        !Number.isSafeInteger(inputTokens) ||
        inputTokens < 0 ||
        !Number.isSafeInteger(outputTokens) ||
        outputTokens < 0 ||
        ![costUsd, latencyMs, firstTextMs].every(
          (n) => n === null || (Number.isFinite(n) && n >= 0),
        ) ||
        latencyMs === null ||
        bytes(JSON.stringify(completed)) + 1 > size
      )
        throw new Error("Invalid private game model receipt");
      modelCalls.push(completed);
      return value;
    } catch (error) {
      closed = true;
      modelCalls.push({
        ...receipt,
        servedModel: "unknown",
        inputTokens: 0,
        outputTokens: 0,
        costUsd: null,
        latencyMs: performance.now() - start,
        firstTextMs: null,
      });
      throw error;
    } finally {
      pending = undefined;
      finished.resolve();
    }
  };
  let decisionFailed = true;
  let target: string | null = null;
  const client = new PrivateGameClient(origin, async (url, init) => {
    const action = new URL(url instanceof Request ? url.url : url);
    const actionId = crypto.randomUUID();
    action.searchParams.set("actionId", actionId);
    // A transport failure may hide a committed action. Complete by its unique ID in that case.
    target = actionId;
    const response = await fetch(action, {
      ...init,
      headers: { ...init?.headers, "Clockgrove-Call": header },
    });
    target = response.headers.get("Clockgrove-Call-Sequence") ?? (response.ok ? actionId : null);
    return response;
  });
  let text = "";
  try {
    const action = await turn.decide(call);
    decisionFailed = false;
    const answer = await client.act(gameId, token, action);
    text = await turn.answer(answer, call);
    return { answer, text };
  } finally {
    closed = true;
    await pending;
    await complete();
  }

  async function complete() {
    if (decisionFailed && modelCalls.length) {
      // An unsuccessful decision still incurred a call, recorded as not understood.
      const response = await fetch(calls, {
        method: "POST",
        headers: { ...headers, "Clockgrove-Call": header },
        body: "{}",
      });
      if (!response.ok) throw await refusalFrom(response);
      target = response.headers.get("Clockgrove-Call-Sequence");
      if (!target) throw new Error("Missing private game sequence");
    }
    if (target) {
      const response = await fetch(`${calls}/${target}/complete`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          modelCalls,
          answerBytes: bytes(text),
          elapsedMs: performance.now() - started,
        }),
      });
      if (!response.ok) throw await refusalFrom(response);
    }
  }
}
