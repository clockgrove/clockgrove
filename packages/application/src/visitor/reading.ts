import type { SpaceId } from "@clockgrove/contracts";
import { isClaimTerm } from "@clockgrove/domain";
import type { VisitorAccepted, VisitorDeclined, VisitorPayload } from "./family.js";

/** A media desk item id: a lowercase UUID. */
export const MEDIA_ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The id the server gives words it keeps apart: 64 hex digits that say nothing of them. */
export const HELD_WORDS_ID = /^[0-9a-f]{64}$/u;

/** An act open to whoever has joined, carrying `fields`; anyone else is told to join first. */
export function joined<const Fields extends object>(fields: Fields) {
  return (anchor: SpaceId | null): VisitorDeclined | (VisitorAccepted & Fields) =>
    anchor === null
      ? { ok: false, code: "not-joined", reason: "Join as a visitor first." }
      : { ok: true, spaceId: anchor, transition: null, ...fields };
}

/** Whether the payload holds its version and exactly these fields. */
export function holdsOnly(payload: VisitorPayload, ...fields: readonly string[]): boolean {
  return (
    Object.keys(payload).length === fields.length + 1 && fields.every((field) => field in payload)
  );
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The action a recorded `visitor.mobility` payload carries. */
export const actionOf = (payload: unknown) =>
  isRecord(payload) ? (payload.action as { readonly kind?: unknown } | undefined) : undefined;

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** The fields an action of `record`'s own kind takes, when this family has such a kind. */
export function fieldsOf<Kind extends string>(
  table: Readonly<Record<Kind, readonly string[]>>,
  kind: unknown,
): readonly string[] | undefined {
  return typeof kind === "string" && Object.hasOwn(table, kind) ? table[kind as Kind] : undefined;
}

/** An action of one of `table`'s kinds with exactly that kind's fields, each of them `valid`. */
export function decodeAction<Action extends { readonly kind: string }>(
  table: Readonly<Record<Action["kind"], readonly string[]>>,
  value: unknown,
  valid: (field: string, value: unknown) => boolean,
): Action | undefined {
  if (!isRecord(value)) return undefined;
  const fields = fieldsOf(table, value.kind);
  if (
    !fields ||
    Object.keys(value).length !== fields.length + 1 ||
    !fields.every((field) => valid(field, value[field]))
  )
    return undefined;
  return Object.fromEntries(
    ["kind", ...fields].map((field) => {
      const held = value[field];
      return [field, Array.isArray(held) ? [...held] : held];
    }),
  ) as unknown as Action;
}

/** Every text in `value`, at any depth, with the names of its fields. */
export function* textsIn(value: unknown): Iterable<string> {
  if (typeof value === "string") yield value;
  else if (Array.isArray(value)) for (const item of value) yield* textsIn(item);
  else if (typeof value === "object" && value !== null)
    for (const [name, item] of Object.entries(value)) {
      yield name;
      yield* textsIn(item);
    }
}

/** Whether a fact's optional claim `term` is absent or well formed. */
export function termed(record: Record<string, unknown>): boolean {
  return !("term" in record) || isClaimTerm(record.term);
}
