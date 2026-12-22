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
