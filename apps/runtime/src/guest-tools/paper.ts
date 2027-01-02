import { EditionRefusedError } from "../gazette.js";
import { text } from "./schema.js";

export const paperDay = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;
/** An edition item's citations, as the why tools take them. */
export const citations = { type: "array", items: text, minItems: 1 } as const;

/** Reads from the world's paper; with no paper, or a refused day, the tool's error. */
export async function readPaper<T extends object>(
  read: () => Promise<T | undefined>,
): Promise<T | { ok: false; status: number; error: string; reason?: string }> {
  try {
    return (await read()) ?? { ok: false, status: 503, error: "gazette-unavailable" };
  } catch (error) {
    if (!(error instanceof EditionRefusedError)) throw error;
    return { ok: false, status: 409, error: error.code, reason: error.reason };
  }
}

/** A tool's answer from the world's paper: its JSON text and `structuredContent`, or its error. */
export async function answerFromPaper<T extends object>(
  fail: (text: string) => void,
  read: () => Promise<T | undefined>,
) {
  const value = await readPaper(read);
  const text = JSON.stringify(value);
  if ("ok" in value && value.ok === false) {
    fail(text);
    return { content: [{ type: "text" as const, text }], isError: true };
  }
  return { content: [{ type: "text" as const, text }], structuredContent: { ...value } };
}
