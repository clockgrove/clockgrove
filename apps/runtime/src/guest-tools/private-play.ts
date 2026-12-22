import { firstMoves } from "../first-moves.js";
import { type Fields, message } from "./schema.js";

export function guestActions(body: Record<string, unknown>) {
  const view = body.answer as Parameters<typeof firstMoves>[0];
  return [...(body.actions as unknown[]), ...firstMoves(view, lookThings(body)).suggestions];
}

/** The things a look body lists, the ids its actions may name. */
export function lookThings(body: Record<string, unknown>) {
  return Array.isArray(body.things) ? (body.things as { id: string; description: string }[]) : [];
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
      const text = JSON.stringify({
        ok: false,
        status: response.status,
        error,
        ...(category !== undefined && { category }),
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
