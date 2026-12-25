import type { ObjectId } from "@clockgrove/contracts";
import {
  type ContainmentState,
  containmentSchema,
  conversationModeSchema,
  type ResourceState,
  resourceSchema,
  shelterSchema,
  weatherExposureSchema,
} from "../components/catalog/index.js";
import { entitiesInside, entitiesWithComponent, findEntity, withEntities } from "../entity-list.js";
import { exactRecord, fail, literal, oneOf, text } from "../spatial/parse.js";
import type { WorldEntity, WorldState } from "../world.js";

const fields = {
  "clockgrove.shelter": "shelter",
  "clockgrove.resource": "resource",
  "clockgrove.containment": "containment",
  "clockgrove.weather-exposure": "weatherProtection",
  "clockgrove.conversation-mode": "conversationMode",
} as const;
type EditableComponent = keyof typeof fields;
export type AuthoredComponentIds = Readonly<Partial<Record<EditableComponent, string>>>;
const types = Object.keys(fields) as EditableComponent[];

export interface ComponentInstance {
  readonly id: string;
  readonly objectId: ObjectId;
  readonly type: EditableComponent;
}
export interface AuthoredComponentChange extends ComponentInstance {
  readonly action: "create" | "update" | "remove";
  readonly version: 1;
  readonly value: unknown;
}

/** The SDK keys an installed instance by its object and component type. Preserve explicit changeset IDs. */
export function componentInstances(entity: WorldEntity): readonly ComponentInstance[] {
  return types
    .filter((type) => entity[fields[type]] !== undefined)
    .map((type) => ({
      id: entity.authoredComponentIds?.[type] ?? `${entity.objectId}/${type}@1`,
      objectId: entity.objectId,
      type,
    }));
}

/** The id of the thing that holds a component whose id was derived, not authored. */
export function derivedComponentHost(componentId: string): string | undefined {
  return /^(.+)\/clockgrove\.[a-z-]+@1$/u.exec(componentId)?.[1];
}

/** The component with this id on each thing that holds one: those given it, and its derived host. */
function instancesWithId(
  entities: readonly WorldEntity[],
  componentId: string,
): readonly ComponentInstance[] {
  const hosts = new Set(entitiesWithComponent(entities, componentId));
  const derived = derivedComponentHost(componentId);
  if (derived !== undefined) hosts.add(derived);
  return [...hosts].flatMap((id) => {
    const host = findEntity(entities, id);
    return host === undefined
      ? []
      : componentInstances(host).filter((instance) => instance.id === componentId);
  });
}

/**
 * Component ids are unique in the state. With `changed`, the rest was checked before: only a
 * changed entity can miss a declared component or hold an id another entity holds.
 */
export function validateComponentIdentities(
  state: WorldState,
  changed?: ReadonlySet<WorldEntity>,
): void {
  if (changed === undefined && !state.entities.some((e) => e.authoredComponentIds)) return;
  const ids = new Set<string>();
  const claim = (entity: WorldEntity) => {
    for (const instance of componentInstances(entity)) {
      if (ids.has(instance.id))
        return fail("entity.authoredComponentIds", "duplicate component identity");
      ids.add(instance.id);
    }
  };
  for (const entity of changed ?? state.entities) {
    for (const [type, id] of Object.entries(entity.authoredComponentIds ?? {})) {
      if (!Object.hasOwn(fields, type) || entity[fields[type as EditableComponent]] === undefined)
        return fail("entity.authoredComponentIds", "declared component instance is missing");
      text(id, "entity.authoredComponentIds");
    }
    claim(entity);
  }
  for (const entity of changed ?? [])
    if (
      componentInstances(entity).some(({ id }) =>
        instancesWithId(state.entities, id).some(({ objectId }) => objectId !== entity.objectId),
      )
    )
      return fail("entity.authoredComponentIds", "duplicate component identity");
}

/** Whether a change leaves an entity's component ids as they were. */
export function sameComponentIdentities(
  previous: WorldEntity | undefined,
  next: WorldEntity,
): boolean {
  return (
    previous !== undefined &&
    previous.authoredComponentIds === next.authoredComponentIds &&
    types.every(
      (type) => (previous[fields[type]] === undefined) === (next[fields[type]] === undefined),
    )
  );
}

/** Restore previously authored instance values after an archetype change. */
export function retainAuthoredComponents(previous: WorldEntity, next: WorldEntity): WorldEntity {
  if (!previous.authoredComponentIds) return next;
  const result = { ...next, authoredComponentIds: previous.authoredComponentIds };
  for (const instance of componentInstances(previous)) {
    if (previous.authoredComponentIds[instance.type] !== undefined)
      Object.assign(result, { [fields[instance.type]]: previous[fields[instance.type]] });
  }
  if (previous.authoredComponentIds["clockgrove.conversation-mode"] !== undefined) {
    const { scriptedConversationLines: _script, ...withoutScript } = result;
    return previous.scriptedConversationLines === undefined
      ? withoutScript
      : { ...withoutScript, scriptedConversationLines: previous.scriptedConversationLines };
  }
  return result;
}

function requireExistingStock(host: WorldEntity, next: ResourceState | undefined) {
  const prior = host.resource;
  if (
    (prior?.quantity ?? 0) !== (next?.quantity ?? 0) ||
    (prior?.quantity && prior.kind !== next?.kind)
  )
    return fail("payload.value", "an authored component cannot add, discard or convert stock");
}
function requireExistingContents(
  state: WorldState,
  host: WorldEntity,
  next: ContainmentState | undefined,
) {
  if (host.containment?.containerId !== next?.containerId)
    return fail("payload.value", "move material through an ordinary containment command");
  const count = [...entitiesInside(state.entities, host.objectId)].length;
  if (count > (next?.capacity ?? 0))
    return fail("payload.value", "the container must still hold every current child");
}
function editableValue(
  state: WorldState,
  host: WorldEntity,
  type: EditableComponent,
  value: unknown,
) {
  switch (type) {
    case "clockgrove.shelter":
      return shelterSchema.parse(value);
    case "clockgrove.weather-exposure":
      return weatherExposureSchema.parse(value);
    case "clockgrove.conversation-mode":
      return conversationModeSchema.parse(value).mode;
    case "clockgrove.resource": {
      const resource = resourceSchema.parse(value);
      requireExistingStock(host, resource);
      return resource;
    }
    case "clockgrove.containment": {
      const containment = containmentSchema.parse(value);
      requireExistingContents(state, host, containment);
      return containment;
    }
  }
}
export function applyAuthoredComponent(
  state: WorldState,
  change: AuthoredComponentChange,
): readonly WorldEntity[] {
  const host = findEntity(state.entities, change.objectId);
  if (!host || (host.lifecycle && host.lifecycle.status !== "active"))
    return fail("payload.entityId", "an active host is required");
  literal(change.version, "payload.componentVersion", 1);
  const type = oneOf(change.type, "payload.componentType", types);
  const key = fields[type];
  const existing = instancesWithId(state.entities, change.id)[0];
  if (change.action === "create") {
    if (existing || host[key] !== undefined)
      return fail("payload.id", "component or ID already assigned");
  } else if (!existing || existing.objectId !== host.objectId || existing.type !== type)
    return fail("payload.id", "the ID must address this host and component type");
  const ids = { ...host.authoredComponentIds };
  const { [key]: _old, authoredComponentIds: _ids, ...rest } = host;
  let entity: WorldEntity = rest;
  if (type === "clockgrove.conversation-mode") {
    const { scriptedConversationLines: _script, ...withoutScript } = entity;
    entity = withoutScript;
  }
  if (change.action === "remove") {
    if (change.value !== null) return fail("payload.value", "removal requires an empty value");
    if (type === "clockgrove.resource") requireExistingStock(host, undefined);
    if (type === "clockgrove.containment") requireExistingContents(state, host, undefined);
    delete ids[type];
  } else {
    entity = { ...entity, [key]: editableValue(state, host, type, change.value) };
    if (type === "clockgrove.conversation-mode") {
      const { scriptedLines } = conversationModeSchema.parse(change.value);
      if (scriptedLines !== undefined)
        entity = { ...entity, scriptedConversationLines: scriptedLines };
    }
    ids[type] = change.id;
  }
  if (Object.keys(ids).length) entity = { ...entity, authoredComponentIds: ids };
  return withEntities(state.entities, [[host.objectId, entity]]);
}

export function authoredComponent(
  action: AuthoredComponentChange["action"],
  state: WorldState,
  value: unknown,
  installed: readonly string[],
): AuthoredComponentChange {
  const p = exactRecord(value, "payload", [
    "schemaVersion",
    "opId",
    "action",
    "target",
    "id",
    ...(action === "create" ? ["symbol"] : []),
    ...(action === "remove" ? [] : ["entityId", "componentType", "componentVersion", "value"]),
  ]);
  literal(p.schemaVersion, "payload.schemaVersion", 1);
  literal(p.action, "payload.action", action);
  literal(p.target, "payload.target", "component");
  text(p.opId, "payload.opId");
  if (action === "create" && p.symbol !== null) text(p.symbol, "payload.symbol");
  const ref = (key: string) =>
    text(exactRecord(p[key], `payload.${key}`, ["id"]).id, `payload.${key}.id`);
  const id = action === "create" ? text(p.id, "payload.id") : ref("id");
  if (action === "remove") {
    const found = instancesWithId(state.entities, id)[0];
    if (!found) return fail("payload.id", "component instance is missing");
    return { ...found, action, version: 1, value: null };
  }
  const type = oneOf(p.componentType, "payload.componentType", types);
  const version = literal(p.componentVersion, "payload.componentVersion", 1);
  if (!installed.includes(`${type}@${version}`))
    return fail("payload.componentType", "installed component required");
  const entityId = ref("entityId");
  const host = findEntity(state.entities, entityId);
  if (!host) return fail("payload.entityId", "host is missing");
  return { id, objectId: host.objectId, type, version, action, value: p.value };
}
