// package-export: *

import type { ObjectId, SimTimeMs, SpaceId } from "@clockgrove/contracts";
import { DomainValidationError } from "./actor-process.js";
import { entityIsActive } from "./ecology/ecology.js";
import { entitiesNaming, findEntity, withEntities } from "./entity-list.js";
import type { Track } from "./footprints.js";
import { goneTo, withContents } from "./relocation.js";
import type { SemanticPose } from "./spatial.js";
import type { WorldEntity, WorldEvent, WorldState } from "./world.js";

/** The longest call, and the longest reason for leaving: the limit of a visitor's own words. */
export const CHARACTER_TEXT_LIMIT = 512;

/**
 * A character and a player talking with each other. It is open until `until`, which each word between
 * them moves on, so an exchange nobody ends lapses; a lapsed one is dropped at the next change.
 */
export interface Exchange {
  readonly actorId: ObjectId;
  readonly personaId: string;
  readonly until: SimTimeMs;
}

/** The latest wrong of one player that a resident has warned others of. */
export interface WarnedOf {
  readonly personaId: string;
  readonly at: number;
  readonly atRevision?: number;
}

/** What a character does of its own accord, and the exchanges it is held by. */
export type CharacterEventData =
  | Readonly<{
      type: "character.turned";
      payload: Readonly<{ objectId: ObjectId; towardId: ObjectId }>;
    }>
  | Readonly<{
      type: "character.called";
      payload: Readonly<{ objectId: ObjectId; text: string; warned?: WarnedOf }>;
    }>
  /** Said in the room the character leaves; `character.arrived` follows it in the same command. */
  | Readonly<{
      type: "character.left";
      payload: Readonly<{ objectId: ObjectId; toSpaceId: SpaceId; reason: string }>;
    }>
  | Readonly<{
      type: "character.arrived";
      payload: Readonly<{
        objectId: ObjectId;
        fromSpaceId: SpaceId;
        answeredCall?: ObjectId;
        tracks?: readonly Track[];
        /** Local marks available for sight before the arriving walker covers any tracks. */
        marks?: readonly { readonly eventId: string; readonly thingId?: string }[];
        spaceId: SpaceId;
        pose: SemanticPose;
        /** What it holds and whoever it leads, with what they hold; absent when there is none. */
        along?: readonly ObjectId[];
      }>;
    }>
  | Readonly<{ type: "exchange.opened"; payload: Exchange }>
  | Readonly<{
      type: "exchange.ended";
      payload: Readonly<{ actorId: ObjectId; personaId: string }> &
        (
          | Readonly<{ by: "player" }>
          /** The character's own rule sent it away; `reason` is what the player is told. */
          | Readonly<{ by: "character"; reason: string }>
        );
    }>;

export function isCharacterText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= CHARACTER_TEXT_LIMIT &&
    value.trim() === value &&
    !value.includes("\u0000") &&
    value.isWellFormed()
  );
}

/** The exchanges still open at the state's time. */
export function openExchanges(
  state: Pick<WorldState, "exchanges" | "simulationTime">,
  time: bigint = state.simulationTime,
): readonly Exchange[] {
  return state.exchanges?.filter(({ until }) => until > time) ?? [];
}

const compare = (left: Exchange, right: Exchange): number =>
  left.actorId !== right.actorId
    ? left.actorId < right.actorId
      ? -1
      : 1
    : left.personaId < right.personaId
      ? -1
      : left.personaId > right.personaId
        ? 1
        : 0;

export function validateExchanges(value: unknown): void {
  const fail = (path: string): never => {
    throw new DomainValidationError(path, "invalid exchange");
  };
  if (!Array.isArray(value) || value.length === 0) return fail("state.exchanges");
  for (const [index, item] of (value as Exchange[]).entries()) {
    const at = `state.exchanges[${index}]`;
    if (typeof item !== "object" || item === null || Object.keys(item).length !== 3)
      return fail(at);
    for (const key of ["actorId", "personaId"] as const)
      if (typeof item[key] !== "string" || item[key].length === 0) fail(`${at}.${key}`);
    if (typeof item.until !== "bigint" || item.until < 0n) fail(`${at}.until`);
    if (index > 0 && compare(value[index - 1], item) >= 0) fail(at);
  }
}

/** Whether an entity is a character, alive or dead: it has needs or can be talked with. */
export function hasCharacter(entity: WorldEntity): boolean {
  return entity.actor !== undefined || entity.conversationMode !== undefined;
}

/** Whoever can act of its own accord: a living character. */
export function isCharacter(entity: WorldEntity | undefined): entity is WorldEntity {
  return entity !== undefined && entityIsActive(entity) && hasCharacter(entity);
}

/** What whoever talks with someone on a lead is told when they are taken out of the room. */
const LED_AWAY = "I am being led away.";

/**
 * The ends of every exchange of those in `gone`, who leave the room: `goer` for its own `reason`,
 * and the rest because it leads them. `time` is when they go, where the state is of before then: an
 * exchange that has lapsed by then has no end to tell.
 */
export function exchangesBrokenOff(
  state: Pick<WorldState, "exchanges" | "simulationTime">,
  gone: ReadonlySet<string>,
  goer?: { readonly objectId: ObjectId; readonly reason: string },
  time: bigint = state.simulationTime,
): readonly Extract<CharacterEventData, { type: "exchange.ended" }>[] {
  return openExchanges(state, time).flatMap(({ actorId, personaId }) => {
    if (!gone.has(actorId)) return [];
    const reason = actorId === goer?.objectId ? goer.reason : LED_AWAY;
    return [
      { type: "exchange.ended" as const, payload: { actorId, personaId, by: "character", reason } },
    ];
  });
}

/** The state without the exchanges of a character that can no longer talk. */
export function withoutExchangesOf(state: WorldState, actorId: ObjectId): WorldState {
  if (!state.exchanges?.some((exchange) => exchange.actorId === actorId)) return state;
  const { exchanges, ...rest } = state;
  const others = exchanges.filter((exchange) => exchange.actorId !== actorId);
  return { ...rest, ...(others.length > 0 && { exchanges: others }) };
}

/** What a character event changes of a state, beside its revision and time. */
export function reduceCharacterEvent(
  state: WorldState,
  event: WorldEvent & CharacterEventData,
): Pick<WorldState, "entities" | "exchanges"> {
  const { entities } = state;
  const fail = (path: string, message: string): never => {
    throw new DomainValidationError(`event.payload.${path}`, message);
  };
  if (event.type === "exchange.opened" || event.type === "exchange.ended") {
    const { actorId, personaId } = event.payload;
    const open = openExchanges(state, event.simulationTime);
    const others = open.filter(
      (exchange) => exchange.actorId !== actorId || exchange.personaId !== personaId,
    );
    if (event.type === "exchange.ended") {
      if (others.length === open.length) fail("actorId", "no exchange is open");
      return { entities, ...(others.length > 0 && { exchanges: others }) };
    }
    if (!isCharacter(findEntity(entities, actorId)))
      fail("actorId", "does not reference a living character");
    if (event.payload.until <= event.simulationTime) fail("until", "must be ahead");
    return { entities, exchanges: [...others, event.payload].sort(compare) };
  }
  const { objectId } = event.payload;
  const kept = { entities, ...(state.exchanges && { exchanges: state.exchanges }) };
  const character = findEntity(entities, objectId);
  if (!isCharacter(character)) return fail("objectId", "does not reference a living character");
  switch (event.type) {
    case "character.turned":
      if (findEntity(entities, event.payload.towardId) === undefined)
        fail("towardId", "does not reference a declared entity");
      return kept;
    case "character.called": {
      const { text, warned } = event.payload;
      if (!isCharacterText(text)) fail("text", "expected a line of text");
      if (!warned) return kept;
      const others = character.warned?.filter((one) => one.personaId !== warned.personaId) ?? [];
      const changed = new Map([[objectId, { ...character, warned: [...others, warned] }]]);
      return { ...kept, entities: withEntities(entities, changed) };
    }
    case "character.left":
      if (!isCharacterText(event.payload.reason)) fail("reason", "expected a line of text");
      return kept;
    case "character.arrived": {
      const { fromSpaceId, spaceId, pose, along = [] } = event.payload;
      if (character.spaceId !== fromSpaceId || spaceId === fromSpaceId)
        fail("fromSpaceId", "must be the room the character stands in");
      if (character.movement?.status === "active") fail("objectId", "is still walking");
      const moved = withContents(entities, [objectId, ...along]);
      const changed = new Map<string, WorldEntity>();
      for (const id of moved) {
        const entity = findEntity(entities, id);
        if (entity !== undefined) {
          const arrived = goneTo(entity, spaceId, pose);
          changed.set(
            id,
            id === objectId && event.payload.answeredCall
              ? {
                  ...arrived,
                  answeredCall: { callerId: event.payload.answeredCall, revision: state.revision },
                }
              : arrived,
          );
        }
        // Nobody left behind can still be about what went: whoever chose to go to it chooses anew.
        for (const naming of entitiesNaming(entities, id)) {
          const { selectedAction, ...left } = findEntity(entities, naming)!;
          if (!moved.has(naming) && selectedAction?.targetObjectId === id)
            changed.set(naming, left);
        }
      }
      return { ...kept, entities: withEntities(entities, changed) };
    }
  }
}
