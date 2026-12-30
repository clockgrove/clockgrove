// package-export: *

import type { ObjectId } from "@clockgrove/contracts";
import { DomainValidationError } from "./actor-process.js";
import { findEntity, withEntities } from "./entity-list.js";
import { together } from "./faults.js";
import { exactRecord, fail, literal, oneOf } from "./spatial/parse.js";
import { sameCoordinates } from "./spatial/reduce.js";
import { shelterMatches } from "./state-checks.js";
import type { WorldBehaviorPolicy, WorldEntity, WorldState } from "./world.js";

export type ConfrontationOutcome = "win" | "lose";
export interface ConfrontationConsequence {
  readonly playerTo: ObjectId;
  readonly residentTo: ObjectId;
  readonly memory: string;
}
export interface ConfrontationDeclaration {
  readonly id: string;
  readonly kind: "duel" | "standoff" | "chase";
  readonly playerId: ObjectId;
  readonly residentId: ObjectId;
  readonly at: ObjectId;
  readonly tell: string;
  readonly outcomes: Readonly<Record<ConfrontationOutcome, ConfrontationConsequence>>;
}
export interface ConfrontationProgress {
  readonly id: string;
  readonly playerId: ObjectId;
  readonly residentId: ObjectId;
  readonly phase: "ready" | "tell" | "opening" | ConfrontationOutcome;
}
export interface ConfrontationMemory {
  readonly id: string;
  readonly residentId: ObjectId;
  readonly outcome: ConfrontationOutcome;
  readonly memory: string;
}
export type ConfrontationEventData =
  | {
      readonly type: "confrontation.started" | "confrontation.opened";
      readonly payload: {
        readonly id: string;
        readonly playerId: ObjectId;
        readonly residentId: ObjectId;
      };
    }
  | {
      readonly type: "confrontation.resolved";
      readonly payload: ConfrontationMemory &
        ConfrontationConsequence & { readonly playerId: ObjectId };
    };
export interface ConfrontationPayload {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly action?: "wait" | "act";
}
const name = (value: unknown, path: string): string => {
  if (typeof value !== "string" || !value.trim()) return fail(path, "must be a nonempty string");
  return value;
};
function array(value: unknown, path: string): asserts value is readonly unknown[] {
  if (!Array.isArray(value)) fail(path, "must be an array");
}

function unique(values: readonly { readonly id: string }[], path: string) {
  if (new Set(values.map((v) => v.id)).size !== values.length) fail(path, "duplicate encounter id");
}
export function validateConfrontations(
  value: unknown,
): asserts value is readonly ConfrontationDeclaration[] {
  array(value, "policy.confrontations");
  together<void>((attempt) => {
    for (const [i, raw] of value.entries())
      attempt(() => checkConfrontation(raw, `policy.confrontations[${i}]`));
    const named = (value as readonly ConfrontationDeclaration[]).filter(
      (item) => typeof item?.id === "string",
    );
    attempt(() => unique(named, "policy.confrontations"));
    // The list is named as it always was, then each repeated encounter.
    for (const [i, item] of (value as readonly ConfrontationDeclaration[]).entries())
      if (named.includes(item) && named.findIndex(({ id }) => id === item.id) < named.indexOf(item))
        attempt(() => fail(`policy.confrontations[${i}].id`, "duplicate encounter id"));
  });
}
function checkConfrontation(raw: unknown, at: string): void {
  together<void>((attempt) => {
    const names = (record: Record<string, unknown>, fields: readonly string[], path: string) => {
      for (const field of fields) attempt(() => name(record[field], `${path}.${field}`));
    };
    const item = exactRecord(
      raw,
      at,
      ["id", "kind", "playerId", "residentId", "at", "tell", "outcomes"],
      [],
      attempt,
    );
    names(item, ["id", "playerId", "residentId", "at", "tell"], at);
    if (item.playerId === item.residentId)
      attempt(() => fail(`${at}.residentId`, "must differ from player"));
    attempt(() => oneOf(item.kind, `${at}.kind`, ["duel", "standoff", "chase"]));
    const outcomes = exactRecord(item.outcomes, `${at}.outcomes`, ["win", "lose"], [], attempt);
    for (const outcome of ["win", "lose"])
      attempt(() => {
        const path = `${at}.outcomes.${outcome}`;
        const fields = ["playerTo", "residentTo", "memory"];
        names(exactRecord(outcomes[outcome], path, fields, [], attempt), fields, path);
      });
  });
}
export function validateConfrontationState(
  value: unknown,
): asserts value is readonly ConfrontationProgress[] {
  array(value, "state.confrontations");
  for (const [i, raw] of value.entries()) {
    const at = `state.confrontations[${i}]`;
    const item = exactRecord(raw, at, ["id", "playerId", "residentId", "phase"]);
    for (const field of ["id", "playerId", "residentId"]) name(item[field], `${at}.${field}`);
    oneOf(item.phase, `${at}.phase`, ["ready", "tell", "opening", "win", "lose"]);
  }
  unique(value as readonly ConfrontationProgress[], "state.confrontations");
}
export function validateConfrontationMemories(
  value: unknown,
): asserts value is readonly ConfrontationMemory[] {
  array(value, "state.confrontationMemories");
  for (const [i, raw] of value.entries()) {
    const at = `state.confrontationMemories[${i}]`;
    const item = exactRecord(raw, at, ["id", "residentId", "outcome", "memory"]);
    for (const field of ["id", "residentId", "memory"]) name(item[field], `${at}.${field}`);
    oneOf(item.outcome, `${at}.outcome`, ["win", "lose"]);
  }
  unique(value as readonly ConfrontationMemory[], "state.confrontationMemories");
}
export function decodeConfrontationPayload(type: string, value: unknown): ConfrontationPayload {
  const item = exactRecord(
    value,
    "payload",
    type === "confrontation.start" ? ["schemaVersion", "id"] : ["schemaVersion", "id", "action"],
  );
  literal(item.schemaVersion, "payload.schemaVersion", 1);
  name(item.id, "payload.id");
  if (type !== "confrontation.start") oneOf(item.action, "payload.action", ["wait", "act"]);
  return item as unknown as ConfrontationPayload;
}
const active = (entity: WorldEntity | undefined) =>
  entity !== undefined &&
  entity.actor !== undefined &&
  entity.lifecycle?.status !== "dead" &&
  entity.lifecycle?.status !== "retired";
function place(state: WorldState, id: string): WorldEntity {
  const entity = findEntity(state.entities, id);
  if (
    !entity ||
    entity.movement?.status === "active" ||
    entity.lifecycle?.status === "dead" ||
    entity.lifecycle?.status === "retired"
  )
    return fail("payload.id", "encounter entity is unavailable");
  return entity;
}
function colocated(a: WorldEntity, b: WorldEntity) {
  return (
    a.spaceId === b.spaceId &&
    a.pose.frameId === b.pose.frameId &&
    a.pose.frameVersion === b.pose.frameVersion &&
    sameCoordinates(a.pose.coordinates, b.pose.coordinates)
  );
}
export function confrontationDisagreement(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  index?: {
    hasNeeds(id: ObjectId): boolean;
    site(id: ObjectId):
      | {
          spaceId: WorldEntity["spaceId"];
          pose: Pick<WorldEntity["pose"], "frameId" | "frameVersion">;
        }
      | undefined;
  },
): string | undefined {
  if (!policy.confrontations)
    return state.confrontations === undefined && state.confrontationMemories === undefined
      ? undefined
      : "state.confrontations";
  if (!state.confrontations || state.confrontations.length !== policy.confrontations.length)
    return "state.confrontations";
  // Private, so a stored partition leaves them out.
  const memories = state.confrontationMemories ?? [];
  if (memories.some((memory) => !policy.confrontations!.some((d) => d.id === memory.id)))
    return "state.confrontationMemories";
  const hasNeeds = (id: ObjectId) =>
    index ? index.hasNeeds(id) : findEntity(state.entities, id)?.actor !== undefined;
  const site = (id: ObjectId) => {
    if (index) return index.site(id);
    const entity = findEntity(state.entities, id);
    return entity?.actor === undefined ? entity : undefined;
  };
  for (const declaration of policy.confrontations) {
    const progress = state.confrontations.find((p) => p.id === declaration.id);
    if (
      !progress ||
      progress.playerId !== declaration.playerId ||
      progress.residentId !== declaration.residentId
    )
      return "state.confrontations";
    const origin = site(declaration.at);
    if (!hasNeeds(declaration.residentId) || !hasNeeds(declaration.playerId) || !origin)
      return "policy.confrontations";
    for (const id of Object.values(declaration.outcomes).flatMap((o) => [
      o.playerTo,
      o.residentTo,
    ])) {
      const destination = site(id);
      if (
        !destination ||
        destination.spaceId !== origin.spaceId ||
        destination.pose.frameId !== origin.pose.frameId ||
        destination.pose.frameVersion !== origin.pose.frameVersion
      )
        return "policy.confrontations";
    }
    const memory = memories.find((m) => m.id === declaration.id);
    if (progress.phase === "win" || progress.phase === "lose") {
      if (
        memory?.residentId !== declaration.residentId ||
        memory.outcome !== progress.phase ||
        memory.memory !== declaration.outcomes[progress.phase].memory
      )
        return "state.confrontationMemories";
    } else if (memory) return "state.confrontationMemories";
  }
  return undefined;
}
export function planConfrontation(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  type: string,
  payload: ConfrontationPayload,
  actorId: string | undefined,
): ConfrontationEventData {
  const declaration = policy.confrontations?.find((d) => d.id === payload.id);
  if (!declaration || confrontationDisagreement(policy, state))
    return fail("payload.id", "encounter is not installed");
  if (actorId !== declaration.playerId)
    return fail("attribution.effectiveActorId", "only the declared player may act");
  const player = place(state, declaration.playerId);
  const resident = place(state, declaration.residentId);
  if (!active(player) || !active(resident))
    return fail("payload.id", "participants must be active residents");
  const progress = state.confrontations!.find((p) => p.id === payload.id)!;
  const base = {
    id: declaration.id,
    playerId: declaration.playerId,
    residentId: declaration.residentId,
  };
  if (type === "confrontation.start") {
    if (
      progress.phase !== "ready" ||
      !colocated(player, place(state, declaration.at)) ||
      !colocated(player, resident)
    )
      return fail("payload.id", "encounter cannot start here");
    return { type: "confrontation.started", payload: base };
  }
  if (
    (progress.phase !== "tell" && progress.phase !== "opening") ||
    !colocated(player, place(state, declaration.at)) ||
    !colocated(player, resident)
  )
    return fail("payload.id", "encounter is not active here");
  if (progress.phase === "tell" && payload.action === "wait")
    return { type: "confrontation.opened", payload: base };
  const outcome = progress.phase === "opening" && payload.action === "act" ? "win" : "lose";
  const consequence = declaration.outcomes[outcome];
  place(state, consequence.playerTo);
  place(state, consequence.residentTo);
  return { type: "confrontation.resolved", payload: { ...base, outcome, ...consequence } };
}
export function reduceConfrontation(
  state: WorldState,
  event: ConfrontationEventData,
): Pick<WorldState, "confrontations" | "confrontationMemories" | "entities"> {
  const progress = state.confrontations?.find((p) => p.id === event.payload.id);
  const resolved = event.type === "confrontation.resolved";
  if (
    !progress ||
    (event.type === "confrontation.started"
      ? progress.phase !== "ready"
      : event.type === "confrontation.opened"
        ? progress.phase !== "tell"
        : !["tell", "opening"].includes(progress.phase))
  )
    return fail("event.payload.id", "invalid encounter transition");
  const phase: ConfrontationProgress["phase"] = resolved
    ? event.payload.outcome
    : event.type === "confrontation.opened"
      ? "opening"
      : "tell";
  const confrontations = state.confrontations!.map((p) => (p === progress ? { ...p, phase } : p));
  if (!resolved)
    return {
      confrontations,
      entities: state.entities,
      confrontationMemories: state.confrontationMemories ?? [],
    };
  const p = event.payload;
  const move = (entity: WorldEntity): WorldEntity => {
    const destination =
      entity.objectId === p.playerId
        ? place(state, p.playerTo)
        : entity.objectId === p.residentId
          ? place(state, p.residentTo)
          : undefined;
    if (!destination) return entity;
    const {
      movement: _movement,
      settledDwells: _settledDwells,
      locationId: _location,
      ...rest
    } = entity;
    return { ...rest, pose: destination.pose, spaceId: destination.spaceId };
  };
  const parties = [p.playerId, p.residentId].flatMap((id) => findEntity(state.entities, id) ?? []);
  const moved = withEntities(
    state.entities,
    parties.map((entity) => [entity.objectId, move(entity)]),
  );
  const settled = (previous: WorldEntity): WorldEntity => {
    const entity = findEntity(moved, previous.objectId)!;
    const covers = moved.filter((shelter) => shelterMatches(entity, shelter));
    const shelter =
      covers.find((s) => s.objectId === previous.locationId) ??
      covers.sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0))[0];
    return shelter ? { ...entity, locationId: shelter.objectId } : entity;
  };
  const entities = withEntities(
    moved,
    parties.map((previous) => [previous.objectId, settled(previous)]),
  );
  return {
    confrontations,
    entities,
    confrontationMemories: [
      ...(state.confrontationMemories ?? []),
      { id: p.id, residentId: p.residentId, outcome: p.outcome, memory: p.memory },
    ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
}
export function confrontationRefusal(error: unknown): string | undefined {
  return error instanceof DomainValidationError ? error.path : undefined;
}
