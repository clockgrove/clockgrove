import type { JsonSchemaType } from "@modelcontextprotocol/server";

export const text = { type: "string", minLength: 1 } as const;
/** The `confirmation` or `correction` of a `personal-details` refusal, sent with the same text again. */
export const ticket = {
  type: "string",
  minLength: 1,
  description:
    "Only to send the same text again after a personal-details refusal: its confirmation, to share the detail anyway, or its correction, when the refusal was wrong.",
} as const;
export function object(properties: Record<string, JsonSchemaType>): JsonSchemaType {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}
export const kind = (...kinds: string[]): JsonSchemaType =>
  kinds.length === 1 ? { type: "string", const: kinds[0] } : { type: "string", enum: kinds };
export const game = {
  gameId: { type: "string", pattern: "^[a-f0-9-]{36}$" },
  token: text,
} as const;
export const appOnly = { ui: { visibility: ["app"] } };

export const message = (body: unknown) =>
  typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : undefined;

export type Fields = Record<string, unknown>;
export const list = (value: unknown) =>
  (Array.isArray(value) ? value : []).flatMap((v): Fields[] => {
    const entry = message(v);
    return entry === undefined ? [] : [entry];
  });

/** The caller-chosen key that makes repeating an action safe: the repeat answers as the first did. */
export const key = { type: "string", minLength: 1, maxLength: 64 } as const;
export const KEYED =
  " Pass a new key of your choosing with each action, and that same key with the same action only when unsure the first went through: the repeat returns the first answer without acting twice.";
export const KEY_REUSED = {
  ok: false,
  status: 409,
  error: "key-reused",
  reason: "This key was already used for a different action; send a new key for a new action.",
};
