import { CHANGESET_MAX_ID_LENGTH } from "@clockgrove/contracts";
import { z } from "zod";
import { compareUtf16 } from "../components/registry/index.js";
import { together } from "../faults.js";
import { exactRecord, fail, literal, text } from "../spatial/parse.js";
import type { WorldState } from "../world.js";

export const STRUCTURAL_RELATIONSHIPS_TYPE = "clockgrove.structural-relationships";
const name = z
  .string()
  .min(1)
  .max(CHANGESET_MAX_ID_LENGTH)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:@/#-]*$/u);
const edge = z.strictObject({ id: name, kind: name, fromId: name, toId: name });
export type StructuralRelationship = z.infer<typeof edge>;
const declaration = z.strictObject({
  type: z.literal(STRUCTURAL_RELATIONSHIPS_TYPE),
  schemaVersion: z.literal(1),
  kinds: z.array(name),
  relationships: z.array(edge),
});
export type StructuralRelationshipCatalog = z.infer<typeof declaration>;

export function decodeStructuralRelationshipCatalog(value: unknown): StructuralRelationshipCatalog {
  const doc = declaration.parse(value);
  const kinds = new Set(doc.kinds);
  together<void>((attempt) => {
    // The list is named as it always was, then each entry at fault.
    const bad = (list: string, entry: string, message: string) => {
      attempt(() => fail(`policy.${list}`, message));
      attempt(() => fail(`policy.${list}${entry}`, message));
    };
    doc.kinds.forEach((kind, index) => {
      if (doc.kinds.indexOf(kind) < index)
        bad("kinds", `[${index}]`, "duplicate structural relationship kind");
    });
    const ids = new Set<string>();
    for (const [index, item] of doc.relationships.entries()) {
      if (!kinds.has(item.kind))
        bad("relationships", `[${index}].kind`, "undeclared structural relationship kind");
      if (ids.has(item.id))
        bad("relationships", `[${index}].id`, "duplicate structural relationship ID");
      ids.add(item.id);
    }
  });
  return {
    ...doc,
    kinds: doc.kinds.sort(compareUtf16),
    relationships: doc.relationships.sort((a, b) => compareUtf16(a.id, b.id)),
  };
}
export function visibleStructuralRelationships(
  state: WorldState,
  projected: ReadonlySet<string>,
): readonly StructuralRelationship[] {
  return (state.structuralRelationships ?? [])
    .filter((r) => projected.has(r.fromId) && projected.has(r.toId))
    .map(({ id, kind, fromId, toId }) => ({ id, kind, fromId, toId }));
}
export function validateStructuralRelationships(
  state: Pick<WorldState, "structuralRelationships">,
): void {
  const rows = state.structuralRelationships;
  if (rows === undefined) return;
  let prior: string | undefined;
  for (const item of rows) {
    const r = edge.parse(item);
    if (prior !== undefined && compareUtf16(prior, r.id) >= 0)
      return fail("state.structuralRelationships", "relationship IDs must be uniquely ordered");
    prior = r.id;
  }
}
export type StructuralRelationshipChange =
  | { readonly action: "create" | "update"; readonly relationship: StructuralRelationship }
  | { readonly action: "remove"; readonly id: string };

export function applyStructuralRelationship(
  state: WorldState,
  change: StructuralRelationshipChange,
): readonly StructuralRelationship[] {
  const rows = state.structuralRelationships ?? [];
  const id = change.action === "remove" ? change.id : change.relationship.id;
  const prior = rows.find((r) => r.id === id);
  if ((change.action === "create") === !!prior)
    return fail(
      "payload.id",
      prior ? "relationship already exists" : "relationship does not exist",
    );
  const next = rows.filter((r) => r.id !== id);
  if (change.action !== "remove") {
    const parsed = edge.parse(change.relationship);
    for (const endpoint of [parsed.fromId, parsed.toId]) {
      if (
        !state.entities.some(
          (e) => e.objectId === endpoint && (!e.lifecycle || e.lifecycle.status === "active"),
        )
      )
        return fail("payload.relationship", "active structural relationship endpoints required");
    }
    next.push(parsed);
  }
  return next.sort((a, b) => compareUtf16(a.id, b.id));
}
export function authoredRelationship(
  action: StructuralRelationshipChange["action"],
  state: WorldState,
  value: unknown,
  kinds: readonly string[],
  spaceId: string | undefined,
): StructuralRelationshipChange {
  const p = exactRecord(value, "payload", [
    "schemaVersion",
    "opId",
    "target",
    "action",
    "id",
    ...(action === "create" ? ["symbol"] : []),
    ...(action === "remove" ? [] : ["kind", "fromId", "toId"]),
  ]);
  literal(p.schemaVersion, "payload.schemaVersion", 1);
  literal(p.action, "payload.action", action);
  literal(p.target, "payload.target", "relationship");
  text(p.opId, "payload.opId");
  if (action === "create" && p.symbol !== null) text(p.symbol, "payload.symbol");
  const ref = (key: string) =>
    text(exactRecord(p[key], `payload.${key}`, ["id"]).id, `payload.${key}.id`);
  const id = action === "create" ? text(p.id, "payload.id") : ref("id");
  const exposed = new Set<string>(
    state.entities.filter((e) => e.spaceId === spaceId).map((e) => e.objectId),
  );
  const inScope = (r: StructuralRelationship) => exposed.has(r.fromId) && exposed.has(r.toId);
  const old = state.structuralRelationships?.find((r) => r.id === id);
  if ((!old && action !== "create") || (old && !inScope(old)))
    return fail("payload.id", "relationship unavailable in the authorized space");
  if (action === "remove") return { action, id };
  const kind = text(p.kind, "payload.kind");
  if (!kinds.includes(kind))
    return fail("payload.kind", "installed structural relationship kind required");
  const relationship = { id, kind, fromId: ref("fromId"), toId: ref("toId") };
  if (!inScope(relationship))
    return fail("payload.relationship", "both endpoints must be visible in the authorized space");
  return { action, relationship };
}
