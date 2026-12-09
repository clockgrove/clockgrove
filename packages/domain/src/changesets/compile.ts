import {
  type AuthoringCommandType,
  authoringCommandType,
  CHANGESET_GRANTS,
  type ChangesetGrant,
  type ChangesetRef,
  type ChangesetTarget,
} from "@clockgrove/contracts";
import { componentInstances } from "./component.js";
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

function refId(ref: ChangesetRef | null): string | undefined {
  return ref !== null && "id" in ref ? ref.id : undefined;
}

function operationId(operation: NormalizedOperation): string | undefined {
  if (operation.action === "move") return refId(operation.entityId);
  if (operation.action === "seed") return undefined;
  return typeof operation.id === "string" ? operation.id : refId(operation.id);
}

/** Dependencies inside a phase; cross-phase references already follow applyPhase. */
function dependsOn(
  operation: NormalizedOperation,
  prerequisite: NormalizedOperation,
  input: ChangesetValidationInput,
): boolean {
  const id = operationId(prerequisite);
  if (id === undefined) return false;
  if (operation.action === "remove" && prerequisite.action === "remove") {
    const removedId = refId(operation.id);
    if (operation.target === "space") {
      if (prerequisite.target === "space")
        return (
          input.world.spatialRegions?.some(
            (region) => region.regionId === id && region.parent?.regionId === removedId,
          ) ?? false
        );
      if (prerequisite.target === "entity")
        return input.world.entities.some(
          (entity) => entity.objectId === id && entity.spaceId === removedId,
        );
      if (prerequisite.target === "portal")
        return input.world.entities.some(
          (entity) =>
            entity.objectId === id &&
            entity.portal?.endpoints.some(
              (endpoint) => endpoint.kind === "region" && endpoint.regionId === removedId,
            ),
        );
    }
    if (operation.target === "entity") {
      if (prerequisite.target === "entity")
        return input.world.entities.some(
          (entity) =>
            entity.objectId === id &&
            (entity.locationId === removedId || entity.containment?.containerId === removedId),
        );
      if (prerequisite.target === "component")
        return input.world.entities.some(
          (entity) =>
            entity.objectId === removedId &&
            componentInstances(entity).some((component) => component.id === id),
        );
      if (prerequisite.target === "asset-binding")
        return (
          input.world.assetBindings?.some(
            (binding) => binding.bindingId === id && binding.subjectId === removedId,
          ) ?? false
        );
      if (prerequisite.target === "portal") return id === removedId;
    }
    return false;
  }
  if (operation.action === "move" && prerequisite.action === "move")
    return refId(operation.toLocationId) === id;
  if (
    operation.action === "seed" ||
    operation.action === "move" ||
    operation.action === "remove" ||
    prerequisite.action === "remove" ||
    prerequisite.action === "move" ||
    prerequisite.action === "seed"
  )
    return false;
  if (operation.target === "space" && prerequisite.target === "space")
    return operation.region.parent?.regionId === id;
  if (operation.target === "entity" && prerequisite.target === "entity")
    return refId(operation.locationId) === id;
  return false;
}

function applyOrder(operations: readonly NormalizedOperation[], input: ChangesetValidationInput) {
  const pending = operations.toSorted((a, b) => phase(a) - phase(b));
  const dependencies = new Map(
    operations.map((operation) => [
      operation,
      new Set(
        operations.filter(
          (candidate) =>
            candidate !== operation &&
            phase(candidate) === phase(operation) &&
            dependsOn(operation, candidate, input),
        ),
      ),
    ]),
  );
  const ordered: NormalizedOperation[] = [];
  while (pending.length > 0) {
    const currentPhase = phase(pending[0]!);
    const index = pending.findIndex(
      (operation) => phase(operation) === currentPhase && dependencies.get(operation)!.size === 0,
    );
    // Cyclic placement stays in canonical order for the ordinary kernel refusal.
    const next = pending.splice(index < 0 ? 0 : index, 1)[0]!;
    ordered.push(next);
    for (const remaining of pending) dependencies.get(remaining)!.delete(next);
  }
  return ordered;
}

/** Preserve normalized identity while ordering execution by phase and dependency. */
export function compileWorldChangeset(value: unknown, input: ChangesetValidationInput) {
  const result = validateWorldChangeset(value, input);
  if (result.status !== "applicable") return result;
  const commands = applyOrder(result.changeset.operations, input).map(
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
