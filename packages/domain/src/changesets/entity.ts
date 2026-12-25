import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  type ArchetypeDefinition,
  createDefinitionRegistry,
  resolveEffectiveObject,
  type TraitDefinition,
  type VersionedTraitRef,
} from "../archetypes/index.js";
import {
  createInitialComponentRegistry,
  projectEffectiveWorldEntities,
} from "../component-world-adapter.js";
import { compareUtf16 } from "../components/registry/index.js";
import { findEntity } from "../entity-list.js";
import { exactRecord, fail, literal, text } from "../spatial/parse.js";
import type { WorldEntity, WorldState } from "../world.js";

import { retainAuthoredComponents } from "./component.js";
import type { InstalledSuccessorPolicy } from "./successor.js";

export interface AuthoringDefinitions {
  readonly scheduledRules?: readonly import("../rules/rules.js").RuleDefinition[];
  readonly componentTypes?: readonly string[];
  readonly relationshipKinds?: readonly string[];
  readonly relationshipSpaceId?: string;
  readonly portalArchetypes?: readonly string[];
  readonly spaceRegions?: Readonly<Record<string, string>>;
  readonly successorPolicies?: readonly InstalledSuccessorPolicy[];
  readonly archetypes: readonly ArchetypeDefinition[];
  readonly traits: readonly TraitDefinition[];
  readonly assets: readonly string[];
}

const ref = (value: unknown, path: string) =>
  text(exactRecord(value, path, ["id"]).id, `${path}.id`);

export function authoredPlacement(state: WorldState, spaceId: string, locationId?: string) {
  const region = state.spatialRegions?.find((r) => r.regionId === spaceId);
  const location = state.entities.find(
    (e) =>
      e.objectId === locationId &&
      e.spaceId === spaceId &&
      (!e.lifecycle || e.lifecycle.status === "active"),
  );
  if (locationId && !location)
    return fail("payload.locationId", "active location in this space required");
  const shape = region?.shape;
  const pose =
    location?.pose ??
    (region && shape
      ? {
          frameId: region.frameId,
          frameVersion: region.frameVersion,
          coordinates:
            shape.kind === "circle"
              ? shape.center
              : shape.kind === "polygon"
                ? shape.vertices[0]!
                : shape.min,
        }
      : undefined);
  if (!pose)
    return fail("payload.spaceId", "the space or location must supply a physical placement");
  return pose;
}

export function authoredEntity(
  state: WorldState,
  value: unknown,
  definitions: AuthoringDefinitions,
  action: "create" | "update" = "create",
): WorldEntity {
  const p = exactRecord(value, "payload", [
    "schemaVersion",
    "opId",
    "action",
    "target",
    "id",
    "archetypeId",
    "spaceId",
    "locationId",
    ...(action === "create" ? ["symbol"] : []),
  ]);
  literal(p.schemaVersion, "payload.schemaVersion", 1);
  literal(p.target, "payload.target", "entity");
  literal(p.action, "payload.action", action);
  text(p.opId, "payload.opId");
  if (action === "create" && p.symbol !== null) text(p.symbol, "payload.symbol");
  const objectId = decodeOpaqueId(
    action === "create" ? text(p.id, "payload.id") : ref(p.id, "payload.id"),
    "ObjectId",
  );
  const previous = findEntity(state.entities, objectId);
  if (action === "create" ? !!previous : !previous)
    return fail(
      "payload.id",
      action === "create" ? "entity already exists" : "entity does not exist",
    );
  if (previous?.lifecycle && previous.lifecycle.status !== "active")
    return fail("payload.id", "active entity required");
  const spaceId = decodeOpaqueId(ref(p.spaceId, "payload.spaceId"), "SpaceId");
  const locationId =
    p.locationId === null
      ? undefined
      : decodeOpaqueId(ref(p.locationId, "payload.locationId"), "ObjectId");
  const archetype = definitions.archetypes.find((a) => `${a.id}@${a.version}` === p.archetypeId);
  if (!archetype) return fail("payload.archetypeId", "archetype is absent from the installed pack");
  if (previous && (previous.spaceId !== spaceId || previous.locationId !== locationId))
    return fail("payload.spaceId", "an entity update preserves its placement");
  const pose = previous?.pose ?? authoredPlacement(state, spaceId, locationId);
  const archetypeRef = { id: archetype.id, version: archetype.version };
  const registry = createDefinitionRegistry({
    archetypes: definitions.archetypes,
    traits: definitions.traits,
  });
  const pins = new Map<string, VersionedTraitRef>();
  function visit(pin: VersionedTraitRef) {
    const key = `${pin.id}@${pin.version}`;
    if (pins.has(key)) return;
    pins.set(key, pin);
    for (const child of registry.trait(pin).traits) visit(child);
  }
  for (const root of archetype.traits) visit(root);
  const traits = [...pins.values()].sort(
    (a, b) => compareUtf16(a.id, b.id) || a.version - b.version,
  );
  const components = createInitialComponentRegistry();
  const snapshot = (type: string, state: unknown) => ({ type, version: 1, state });
  const scoped = { worldId: state.worldId, timelineId: state.timelineId, objectId };
  const object = resolveEffectiveObject({
    components,
    definitions: registry,
    definition: {
      id: objectId,
      worldId: state.worldId,
      archetype: archetypeRef,
      traits: [],
      overrides: [],
      capabilities: [],
    },
    state: {
      ...scoped,
      spaceId,
      revision: 0n,
      lifecycleStatus: "active",
      components: {
        "clockgrove.identity": snapshot("clockgrove.identity", {
          objectId,
          displayName: objectId,
          aliases: [],
        }),
        "clockgrove.archetype": snapshot("clockgrove.archetype", {
          archetype: archetypeRef,
          traits,
        }),
        "clockgrove.spatial-transform": snapshot("clockgrove.spatial-transform", {
          spaceId,
          pose,
          ...(locationId ? { locationId } : {}),
        }),
      },
    },
    context: {
      ...scoped,
      tenantId: state.tenantId,
      simulationTime: state.simulationTime,
      spatialFrames: state.spatialFrames,
      expectedArchetype: archetypeRef,
      expectedTraits: traits,
    },
  });
  const [entity] = projectEffectiveWorldEntities(state, [object], components);
  if (!entity) return fail("payload.id", "entity projection is missing");
  if (previous) return retainAuthoredComponents(previous, retypeEntity(previous, entity));
  // Runtime creation begins with zero units. A separately authorized seed records the finite source.
  return {
    ...entity,
    ...(entity.resource ? { resource: { ...entity.resource, quantity: 0 } } : {}),
    ...(entity.needs ? { needs: { ...entity.needs, integratedAt: state.simulationTime } } : {}),
  };
}

/** A type edit changes installed capabilities while retaining the object's accumulated physical state. */
function retypeEntity(previous: WorldEntity, next: WorldEntity): WorldEntity {
  if (Boolean(previous.needs) !== Boolean(next.needs))
    return fail(
      "payload.archetypeId",
      "an entity update must preserve the existing actor lifecycle",
    );
  if (previous.resource?.quantity && previous.resource.kind !== next.resource?.kind)
    return fail("payload.archetypeId", "transfer finite stock before changing its resource kind");
  if (previous.containment?.containerId && !next.containment)
    return fail(
      "payload.archetypeId",
      "remove the object from its container before changing containment",
    );
  return {
    ...next,
    ...(next.resource
      ? { resource: { ...next.resource, quantity: previous.resource?.quantity ?? 0 } }
      : {}),
    ...(previous.made && next.resource ? { made: previous.made } : {}),
    ...(previous.useCondition ? { useCondition: previous.useCondition } : {}),
    ...(previous.heldBy ? { heldBy: previous.heldBy } : {}),
    ...(previous.ownership ? { ownership: previous.ownership } : {}),
    ...(previous.knowHow ? { knowHow: previous.knowHow } : {}),
    ...(previous.tiredUntil !== undefined ? { tiredUntil: previous.tiredUntil } : {}),
    ...(previous.burning ? { burning: previous.burning } : {}),
    ...(previous.needs ? { needs: previous.needs } : {}),
    ...(previous.lifecycle ? { lifecycle: previous.lifecycle } : {}),
    ...(previous.selectedAction ? { selectedAction: previous.selectedAction } : {}),
    ...(previous.movement ? { movement: previous.movement } : {}),
    ...(next.physics?.movable && previous.settledDwells
      ? { settledDwells: previous.settledDwells }
      : {}),
    ...(next.containment && previous.containment?.containerId
      ? { containment: { ...next.containment, containerId: previous.containment.containerId } }
      : {}),
  };
}

export interface AuthoredAssetBinding {
  readonly bindingId: string;
  readonly subjectId: string;
  readonly assetId: string;
}
export function authoredRemovalId(value: unknown, target: "entity" | "asset-binding") {
  const p = exactRecord(value, "payload", ["schemaVersion", "opId", "action", "target", "id"]);
  literal(p.schemaVersion, "payload.schemaVersion", 1);
  literal(p.target, "payload.target", target);
  literal(p.action, "payload.action", "remove");
  text(p.opId, "payload.opId");
  return ref(p.id, "payload.id");
}

export function authoredAsset(
  state: WorldState,
  value: unknown,
  definitions: AuthoringDefinitions,
  action: "create" | "update" = "create",
) {
  const p = exactRecord(value, "payload", [
    "schemaVersion",
    "opId",
    "action",
    "target",
    "id",
    "subjectId",
    "assetId",
    ...(action === "create" ? ["symbol"] : []),
  ]);
  literal(p.schemaVersion, "payload.schemaVersion", 1);
  literal(p.target, "payload.target", "asset-binding");
  literal(p.action, "payload.action", action);
  text(p.opId, "payload.opId");
  if (action === "create" && p.symbol !== null) text(p.symbol, "payload.symbol");
  const binding = {
    bindingId: action === "create" ? text(p.id, "payload.id") : ref(p.id, "payload.id"),
    subjectId: ref(p.subjectId, "payload.subjectId"),
    assetId: text(p.assetId, "payload.assetId"),
  };
  if (!definitions.assets.includes(binding.assetId))
    return fail("payload.assetId", "asset is absent from the installed manifest");
  if (
    !state.entities.some(
      (e) => e.objectId === binding.subjectId && (!e.lifecycle || e.lifecycle.status === "active"),
    )
  )
    return fail("payload.subjectId", "active entity required");
  const exists = state.assetBindings?.some((b) => b.bindingId === binding.bindingId) ?? false;
  if (action === "create" ? exists : !exists)
    return fail(
      "payload.id",
      action === "create" ? "binding already exists" : "binding does not exist",
    );
  return binding;
}
