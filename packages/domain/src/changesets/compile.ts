import {
  type AuthoringCommandType,
  authoringCommandType,
  CHANGESET_GRANTS,
  type ChangesetGrant,
  type ChangesetRefusalCode,
  type ChangesetTarget,
} from "@clockgrove/contracts";
import {
  type ChangesetValidationInput,
  type NormalizedOperation,
  validateWorldChangeset,
} from "./validate.js";

export interface CompiledAuthoringCommand {
  readonly type: AuthoringCommandType;
  readonly version: 1;
  readonly grant: ChangesetGrant;
  readonly payload: NormalizedOperation & { readonly schemaVersion: 1 };
}

const applyPhase = {
  space: 0,
  portal: 1,
  entity: 2,
  component: 3,
  relationship: 4,
  "asset-binding": 5,
  "policy-reference": 6,
  rule: 7,
  schedule: 8,
  move: 9,
  seed: 10,
  remove: 11,
} as const satisfies Record<ChangesetTarget | "move" | "seed" | "remove", number>;

function phase(operation: NormalizedOperation): number {
  if (operation.action === "remove") return applyPhase.remove;
  return applyPhase["target" in operation ? operation.target : operation.action];
}

// Validation checks the final hierarchy. Each command also needs a valid intermediate state.
// Take the first ready operation in canonical order, keeping the existing phase boundaries.
function orderForApply(
  operations: readonly NormalizedOperation[],
  input: ChangesetValidationInput,
) {
  const pending = operations.toSorted((a, b) => phase(a) - phase(b));
  const ordered: NormalizedOperation[] = [];
  const regions = new Map((input.world.spatialRegions ?? []).map((r) => [r.regionId, r]));
  const children = new Map<string, number>();
  function countChild(id: string | undefined, delta: number) {
    if (id !== undefined) children.set(id, (children.get(id) ?? 0) + delta);
  }
  for (const r of regions.values()) countChild(r.parent?.regionId, 1);
  const newEntities = new Set(
    operations.flatMap((op) => (op.action === "create" && op.target === "entity" ? [op.id] : [])),
  );

  function ready(op: NormalizedOperation): boolean {
    if (op.action === "create" && op.target === "entity")
      return !op.locationId || !("id" in op.locationId) || !newEntities.has(op.locationId.id);
    if (!("target" in op) || op.target !== "space") return true;
    if (op.action === "remove") return "id" in op.id && !children.get(op.id.id);
    const region = op.region;
    const before = regions.get(region.regionId);
    if (before && before.version !== region.version && children.get(region.regionId)) return false;
    if (!region.parent) return true;
    let ancestor = regions.get(region.parent.regionId);
    if (ancestor?.version !== region.parent.version) return false;
    // Reparenting may first need an old ancestor link to be released by a sibling update.
    while (ancestor) {
      if (ancestor.regionId === region.regionId) return false;
      ancestor = ancestor.parent ? regions.get(ancestor.parent.regionId) : undefined;
    }
    return true;
  }

  while (pending.length) {
    const current = phase(pending[0]!);
    const next = pending.findIndex((op) => phase(op) === current && ready(op));
    if (next < 0) {
      const code: ChangesetRefusalCode =
        current === applyPhase.entity ? "unknown_reference" : "invalid_region";
      return {
        status: "refused" as const,
        refusals: Object.freeze([
          Object.freeze({
            code,
            path: "changeset.operations",
            message: "no valid intermediate order for the remaining placement dependencies",
          }),
        ]),
      };
    }
    const op = pending.splice(next, 1)[0]!;
    if (op.action === "create" && op.target === "entity") newEntities.delete(op.id);
    if ("target" in op && op.target === "space") {
      if (op.action === "remove") {
        if ("id" in op.id) {
          countChild(regions.get(op.id.id)?.parent?.regionId, -1);
          regions.delete(op.id.id);
        }
      } else {
        countChild(regions.get(op.region.regionId)?.parent?.regionId, -1);
        regions.set(op.region.regionId, op.region);
        countChild(op.region.parent?.regionId, 1);
      }
    }
    ordered.push(op);
  }
  return { status: "ordered" as const, operations: ordered };
}

/** Preserve normalized identity and command identifiers while ordering execution. */
export function compileWorldChangeset(value: unknown, input: ChangesetValidationInput) {
  const result = validateWorldChangeset(value, input);
  if (result.status !== "applicable") return result;
  const order = orderForApply(result.changeset.operations, input);
  if (order.status === "refused") return Object.freeze(order);
  const commands = order.operations.map(
    (operation): CompiledAuthoringCommand =>
      Object.freeze({
        type: authoringCommandType(operation),
        version: 1,
        grant: CHANGESET_GRANTS["target" in operation ? operation.target : operation.action],
        payload: Object.freeze({ ...operation, schemaVersion: 1 as const }),
      }),
  );
  return Object.freeze({ ...result, commands: Object.freeze(commands) });
}
