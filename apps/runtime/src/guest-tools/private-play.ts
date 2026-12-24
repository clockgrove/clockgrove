import { firstMoves } from "../first-moves.js";
import type { GuestToolContext } from "./registry.js";
import { type Fields, message } from "./schema.js";

export function guestActions(body: Record<string, unknown>) {
  const view = body.answer as Parameters<typeof firstMoves>[0];
  return [...(body.actions as unknown[]), ...firstMoves(view, lookThings(body)).suggestions];
}

/** The things a look body lists, the ids its actions may name. */
export function lookThings(body: Record<string, unknown>) {
  return Array.isArray(body.things) ? (body.things as { id: string; description: string }[]) : [];
}

/** The name other visitors and refusals call this visitor by, optional on start and join. */
export const visitorName = {
  type: "string",
  minLength: 1,
  maxLength: 64,
  description: "The name other visitors and refusals call you by.",
} as const;

/** What start_game, resume_game and join_game return for the game their answer seats the guest in. */
export function seated(call: GuestToolContext["call"]) {
  return async (body: Fields): Promise<Fields> => {
    const gameId = message(body.answer)?.gameId;
    // Examine suggests only a thing look lists, the ids act answers it for.
    const seen =
      typeof gameId === "string" && typeof body.token === "string"
        ? await call(`/${gameId}/look`, body.token)
        : undefined;
    const look = seen?.ok ? message(await seen.json()) : undefined;
    return {
      gameId,
      narrator: message(body.answer)?.narrator ?? null,
      token: body.token,
      ...(body.opening !== undefined && { opening: body.opening }),
      ...(body.goal !== undefined && { goal: body.goal }),
      answer: body.answer,
      ...(body.assists === true && { assists: true }),
      ...firstMoves(body.answer as Parameters<typeof firstMoves>[0], lookThings(look ?? {})),
    };
  };
}

/** How a private-game tool answers: the picked result, or the game's refusal as the tool's error. */
export function privateAnswers(fail: (text: string) => void) {
  async function answer(response: Response, pick: (body: Fields) => Fields | Promise<Fields>) {
    const raw = await response.text();
    let body: unknown = raw;
    try {
      body = JSON.parse(raw);
    } catch {}
    const value = message(body);
    if (!response.ok || value === undefined) {
      const error = typeof value?.error === "string" ? value.error : body;
      const category = typeof value?.category === "string" ? value.category : undefined;
      const reason = typeof value?.reason === "string" ? value.reason : undefined;
      const text = JSON.stringify({
        ok: false,
        status: response.status,
        error,
        ...(category !== undefined && { category }),
        ...(reason !== undefined && { reason }),
        ...(error === "personal-details" && {
          outcome: value?.outcome,
          kinds: value?.kinds,
          ...(typeof value?.confirmation === "string" && { confirmation: value.confirmation }),
          correction: value?.correction,
        }),
      });
      fail(text);
      return { content: [{ type: "text" as const, text }], isError: true };
    }
    return success(value, await pick(value));
  }
  function success(value: Fields, result: Fields) {
    const content = [{ type: "text" as const, text: JSON.stringify(result) }];
    const played = message(value.answer) ?? value;
    if (played.outcome === "won") content.push({ type: "text", text: "You have won." });
    return { content, structuredContent: result };
  }
  return { answer, success };
}

export type PrivateAnswers = ReturnType<typeof privateAnswers>;
