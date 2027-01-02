// package-export: *

import type { ObjectId, SimTimeMs, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";
import { isCharacter } from "./characters.js";
import { entityIsActive } from "./ecology/ecology.js";
import { entitiesNaming, findEntity, withEntities } from "./entity-list.js";
import { leaveTracks, type Track } from "./footprints.js";
import { holderKey } from "./ownership.js";
import { goneTo, withContents } from "./relocation.js";
import type { SemanticPose } from "./spatial.js";
import {
  carriedFrom,
  clearExposure,
  type Holder,
  holderSchema,
  type LearningSource,
  type PlayerNeeds,
  rememberedPlaces,
  type VisitedPlace,
  type VisitorBody,
  visitorKey,
} from "./visitor-body.js";
import type { WorldEntity, WorldEvent, WorldState } from "./world.js";

/** What the world holds of one person, a visitor or a character alike ([people](../docs/people.md)). */
export interface PersonFacts {
  /** The ids of the know-how they have, in order; absent while they have none. */
  readonly knowHow?: readonly string[];
  readonly startingLessons?: readonly {
    readonly id: string;
    readonly cause: "taught" | "read" | "worked-out";
  }[];
  readonly lessons?: NonNullable<VisitorBody["lessons"]>;
  /** When they will be wholly rested; at or before the world's time, they are. */
  readonly tiredUntil?: SimTimeMs;
}

/** The most people one thing may take to lift, and the most one is asked of. */
export const MOST_BEARERS = 16;

/** A request at a particular way, and the hands committed when it is accepted. */
export interface WaySupport {
  /** A pending request can be answered without discovering the exit. */
  readonly reply?: string;
  readonly spaceId: SpaceId;
  readonly exit: string;
  readonly by: WorldPersonaId;
  /** A second leg up requested for a resident bearing the same load. */
  readonly forCharacterId?: ObjectId;
  readonly helper: Holder;
  readonly help: "leg-up" | "steady" | "hold-open";
  readonly agreed: boolean;
}

const name = z.string().min(1).max(512);
const supportSchema = z.strictObject({
  reply: name.optional(),
  spaceId: name,
  exit: name,
  by: name,
  forCharacterId: name.optional(),
  helper: holderSchema,
  help: z.enum(["leg-up", "steady", "hold-open"]),
  agreed: z.boolean(),
});
export type ResidentHoldFact =
  | {
      readonly action: "hold-for";
      readonly by: WorldPersonaId;
      readonly objectId: ObjectId;
      readonly helper: ObjectId;
    }
  | {
      readonly action: "release-holds";
      readonly spaceId: SpaceId;
      readonly by: WorldPersonaId;
      readonly roots: readonly { readonly objectId: ObjectId; readonly returned: boolean }[];
    };

const holdFactSchema = z.union([
  z.strictObject({ action: z.literal("hold-for"), by: name, objectId: name, helper: name }),
  z.strictObject({
    action: z.literal("release-holds"),
    spaceId: name,
    by: name,
    roots: z.array(z.strictObject({ objectId: name, returned: z.boolean() })).min(1),
  }),
]);

export function parseHoldFact(value: unknown): ResidentHoldFact | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !("action" in value) ||
    (value.action !== "hold-for" && value.action !== "release-holds")
  )
    return;
  const parsed = holdFactSchema.safeParse(value);
  return parsed.success ? (parsed.data as ResidentHoldFact) : undefined;
}

/** Only accepted help occupies a resident. An invitation alone leaves them free. */
export function helpingResidents(state: WorldState) {
  const busy = new Set<ObjectId>();
  for (const { bearers } of openLifts(state))
    for (const bearer of bearers) if (bearer.kind === "character") busy.add(bearer.objectId);
  for (const { agreed, helper, spaceId } of state.waySupport ?? [])
    if (agreed && helper.kind === "character" && standsIn(state, helper, spaceId))
      busy.add(helper.objectId);
  for (const { agreed, helper } of state.holdsFor ?? [])
    if (agreed && helper.kind === "character") busy.add(helper.objectId);
  for (const { heldBy, heldFor } of state.entities)
    if (heldFor && heldBy?.kind === "character") busy.add(heldBy.objectId);
  return busy;
}

export type WayFact =
  | { readonly action: "way-ask" | "way-answer"; readonly support: WaySupport }
  | { readonly action: "way-release"; readonly by: WorldPersonaId; readonly spaceId: SpaceId };

const wayFactSchema = z.union([
  z.strictObject({ action: z.enum(["way-ask", "way-answer"]), support: supportSchema }),
  z.strictObject({ action: z.literal("way-release"), by: name, spaceId: name }),
]);
export function parseWayFact(value: unknown): WayFact | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    !("action" in value) ||
    typeof value.action !== "string" ||
    !value.action.startsWith("way-")
  )
    return;
  const parsed = wayFactSchema.safeParse(value);
  return parsed.success ? (parsed.data as WayFact) : undefined;
}

export function validateSupport(value: unknown) {
  if (value !== undefined && !z.array(supportSchema).min(1).safeParse(value).success)
    throw new DomainValidationError("state.waySupport", "invalid way support");
}

/** Only an agreement settles competing requests for the same crossing. */
export function applyWayFact(state: WorldState, fact: WayFact): WorldState {
  if (fact.action === "way-ask")
    state = replacingRequest(state, personaHolder(fact.support.by), fact.support.helper);
  const open = state.waySupport ?? [];
  if (fact.action === "way-release") {
    const self = personaHolder(fact.by);
    return withSupport(
      state,
      open.filter((one) => one.by !== fact.by && !(one.agreed && sameHolder(one.helper, self))),
    );
  }
  const { support } = fact;
  const left = open.filter(
    (one) =>
      one.by !== support.by ||
      (!support.agreed && !sameHolder(one.helper, support.helper)) ||
      (one.agreed && one.forCharacterId !== support.forCharacterId) ||
      one.spaceId !== support.spaceId ||
      one.exit !== support.exit ||
      one.help !== support.help,
  );
  if (fact.action === "way-ask" || support.agreed) left.push(support);
  return withSupport(state, left);
}

function withSupport(state: WorldState, support: readonly WaySupport[]): WorldState {
  const { waySupport: _, ...rest } = state;
  return support.length ? { ...rest, waySupport: support } : rest;
}

/** A steady hand stays at the way after the person who asked has crossed. */
function leavingWay(
  state: WorldState,
  person: Holder,
  room?: string,
  remains = false,
  crossing?: string,
): WorldState {
  if (!state.waySupport) return state;
  const left = state.waySupport.filter((one) => {
    if (room !== undefined && one.spaceId !== room) return true;
    if (sameHolder(one.helper, person)) return remains;
    if (person.kind === "character") return one.forCharacterId !== person.objectId;
    if (one.by !== person.personaId) return true;
    if (one.agreed && one.help === "leg-up" && crossing !== undefined) return false;
    return remains || (one.agreed && one.exit === crossing);
  });
  return left.length === state.waySupport.length ? state : withSupport(state, left);
}

export function handsOnWays(state: WorldState, person: Holder): number {
  return (
    state.waySupport?.reduce(
      (n, one) =>
        one.agreed && sameHolder(one.helper, person) ? n + (one.help === "leg-up" ? 2 : 1) : n,
      0,
    ) ?? 0
  );
}

/** A lift of one thing by several people: asked for and agreed to, and then borne. */
export interface Lift {
  readonly objectId: ObjectId;
  /** How many it takes, as the thing's facts said when it was first asked for. */
  readonly people: number;
  /** Who agreed, whoever asked first among them; all who bear it once it is up. */
  readonly bearers: readonly Holder[];
  /** Who was asked and has not answered. */
  readonly asked: readonly Holder[];
  /** The bearer who invited each pending helper and the revision of that ask. */
  readonly invitations?: readonly {
    readonly by: Holder;
    readonly helper: Holder;
    readonly revision: string;
  }[];
  readonly up: boolean;
}

export function invitation(lift: Lift, helper: Holder) {
  return lift.invitations?.find((one) => sameHolder(one.helper, helper));
}

function withoutInvitation(lift: Lift, helper: Holder): Lift {
  const { invitations, ...rest } = lift;
  const left = invitations?.filter((one) => !sameHolder(one.helper, helper));
  return {
    ...rest,
    asked: lift.asked.filter((one) => !sameHolder(one, helper)),
    ...(left?.length && { invitations: left }),
  };
}

/** Evaluate and replay an ask against the same state. A failed ask commits no replacement. */
export function replacingRequest(state: WorldState, by: Holder, helper: Holder): WorldState {
  if (by.kind === "persona" && state.waySupport) {
    state = withSupport(
      state,
      state.waySupport.filter(
        (one) => one.agreed || one.by !== by.personaId || !sameHolder(one.helper, helper),
      ),
    );
  }
  if (!state.lifts) return state;
  return withLifts(
    state,
    state.lifts.flatMap((lift) => {
      const prior = invitation(lift, helper);
      if (!prior || !sameHolder(prior.by, by)) return [lift];
      const next = withoutInvitation(lift, helper);
      return next.asked.length || next.bearers.length > 1 ? [next] : [];
    }),
  );
}

/** How someone came to know something. */
export type LearntBy =
  | { readonly kind: "taught"; readonly teacher: Holder }
  | { readonly kind: "read"; readonly objectId: ObjectId }
  | { readonly kind: "worked-out" };

type Borne = { readonly objectId: ObjectId; readonly bearers: readonly Holder[] };

/** Local agreements released together by one character. */
export function heldWays(state: WorldState, objectId: ObjectId, spaceId: SpaceId) {
  return (state.waySupport ?? []).filter(
    (one) =>
      one.agreed &&
      one.spaceId === spaceId &&
      one.helper.kind === "character" &&
      one.helper.objectId === objectId,
  );
}

export type PersonEventData =
  | Readonly<{
      type: "way.released";
      payload: Readonly<{
        objectId: ObjectId;
        spaceId: SpaceId;
        exits: readonly string[];
        lit: boolean;
        withoutSight?: readonly string[];
      }>;
    }>
  | Readonly<{
      type: "person.learned";
      payload: Readonly<{ person: Holder; knowHow: string; by: LearntBy; source?: LearningSource }>;
    }>
  | Readonly<{
      type: "person.worked";
      payload: Readonly<{ person: Holder; until: SimTimeMs; relief?: "warm" | "food" }>;
    }>
  | Readonly<{
      type: "lift.asked";
      payload: Readonly<{
        objectId: ObjectId;
        people: number;
        by: Holder;
        person: Holder;
        /** Nothing holds of what was agreed about it before: whoever asks begins it. */
        anew?: true;
      }>;
    }>
  | Readonly<{
      type: "lift.answered";
      payload: Readonly<{
        objectId: ObjectId;
        person: Holder;
        agreed: boolean;
        /** Whoever else had agreed to it, who are told. */
        others: readonly Holder[];
      }>;
    }>
  /** The moment as many have agreed as it takes: one act of them all. */
  | Readonly<{ type: "lift.raised"; payload: Readonly<Borne> }>
  | Readonly<{
      type: "lift.carried";
      payload: Readonly<
        Borne & {
          views?: Readonly<Record<string, readonly VisitedPlace[]>>;
          tracks?: readonly Track[];
          /** Whoever led the way. */
          by: Holder;
          fromSpaceId: SpaceId;
          spaceId: SpaceId;
          exit: string;
          pose: SemanticPose;
          /** What its bearers hold besides, which goes with them; absent when they hold nothing. */
          along?: readonly ObjectId[];
        }
      >;
    }>
  | Readonly<{ type: "lift.set-down"; payload: Readonly<Borne & { by: Holder }> }>;

export const sameHolder = (left: Holder, right: Holder): boolean =>
  holderKey(left) === holderKey(right);

export const personaHolder = (personaId: WorldPersonaId): Holder => ({
  kind: "persona",
  personaId,
});
export const characterHolder = (objectId: ObjectId): Holder => ({ kind: "character", objectId });

const includes = (people: readonly Holder[], person: Holder) =>
  people.some((one) => sameHolder(one, person));

/**
 * Someone's own facts; undefined for one who is dead or not in the world. Where a visitor stands is
 * no part of them: two visitors with one persona may stand in two rooms (`standsIn`).
 */
export function personIn(
  { entities, visitors }: Pick<WorldState, "entities" | "visitors">,
  person: Holder,
): PersonFacts | undefined {
  if (person.kind === "character") {
    const entity = findEntity(entities, person.objectId);
    return isCharacter(entity) ? entity : undefined;
  }
  // Every body of a persona has the same facts.
  return visitors?.find(
    ({ personaId, spaceId }) => personaId === person.personaId && spaceId !== null,
  );
}

/** Whether someone stands in `spaceId`: a persona does where any visitor with it does. */
export function standsIn(
  state: Pick<WorldState, "entities" | "visitors">,
  person: Holder,
  spaceId: string,
): boolean {
  if (person.kind === "persona")
    return (state.visitors ?? []).some(
      (body) => body.personaId === person.personaId && body.spaceId === spaceId,
    );
  const entity = findEntity(state.entities, person.objectId);
  return isCharacter(entity) && entity.spaceId === spaceId;
}

/**
 * The lifts that still hold: the thing is there, and everyone who agreed is in its room. One that
 * does not hold stays in the state, with no effect, until its thing is asked about again.
 */
export function openLifts(
  state: Pick<WorldState, "entities" | "visitors" | "lifts">,
): readonly Lift[] {
  return (state.lifts ?? []).filter(({ objectId, bearers, up }) => {
    const thing = findEntity(state.entities, objectId);
    return (
      thing !== undefined &&
      thing.heldBy === undefined &&
      (!up || thing.containment?.containerId === undefined) &&
      bearers.every((person) => standsIn(state, person, thing.spaceId))
    );
  });
}

/**
 * What someone bears with others now, if they do. `spaceId` is where a visitor stands: another with
 * their persona may bear something elsewhere, which is not theirs to take along or let go of.
 */
export function borneBy(
  state: Pick<WorldState, "entities" | "visitors" | "lifts">,
  person: Holder,
  spaceId?: string,
): Lift | undefined {
  if (state.lifts === undefined) return undefined;
  return openLifts(state).find(
    ({ objectId, up, bearers }) =>
      up &&
      includes(bearers, person) &&
      (spaceId === undefined || findEntity(state.entities, objectId)?.spaceId === spaceId),
  );
}

/** Whether `objectId` is in the hands of several people now. */
export function isBorne(
  state: Pick<WorldState, "entities" | "visitors" | "lifts">,
  objectId: string,
): boolean {
  return (
    state.lifts?.some((lift) => lift.up && lift.objectId === objectId) === true &&
    openLifts(state).some((lift) => lift.up && lift.objectId === objectId)
  );
}

const count = z.number().int().min(2).max(MOST_BEARERS);
const people = z
  .array(holderSchema)
  .refine((list) => new Set(list.map((one) => holderKey(one as Holder))).size === list.length);
const liftSchema = z
  .strictObject({
    objectId: z.string().min(1),
    people: count,
    bearers: people.min(1),
    asked: people.max(MOST_BEARERS),
    invitations: z
      .array(
        z.strictObject({
          by: holderSchema,
          helper: holderSchema,
          revision: z.string().regex(/^\d+$/u),
        }),
      )
      .min(1)
      .max(MOST_BEARERS)
      .optional(),
    up: z.boolean(),
  })
  .refine(({ people, bearers, asked, up }) =>
    up ? bearers.length === people && asked.length === 0 : bearers.length < people,
  );

export function validateLifts(value: unknown): void {
  const parsed = z.array(liftSchema).min(1).safeParse(value);
  if (
    !parsed.success ||
    parsed.data.some(({ objectId }, at) => at > 0 && parsed.data[at - 1]!.objectId >= objectId)
  )
    throw new DomainValidationError("state.lifts", "invalid lift");
}

/** The state with these lifts; the field is absent when there are none. */
function withLifts(state: WorldState, lifts: readonly Lift[]): WorldState {
  // A request on a resident's behalf lasts only while they bear the load together.
  if (state.waySupport?.some((one) => one.forCharacterId)) {
    state = withSupport(
      state,
      state.waySupport.filter(
        ({ by, forCharacterId }) =>
          !forCharacterId ||
          lifts.some(
            ({ up, bearers }) =>
              up &&
              includes(bearers, personaHolder(by)) &&
              includes(bearers, characterHolder(forCharacterId)),
          ),
      ),
    );
  }
  const { lifts: _old, ...rest } = state;
  if (lifts.length === 0) return rest;
  return { ...rest, lifts: [...lifts].sort((a, b) => (a.objectId < b.objectId ? -1 : 1)) };
}

/**
 * The state once someone went away or a thing is gone: whatever they were lifting lies where it is.
 * What a persona lifts where `others`, visitors who have it too, still stand is lifted on.
 */
export function withoutLiftsOf(
  state: WorldState,
  gone:
    | {
        readonly person: Holder;
        readonly from?: SpaceId | null;
        readonly leaving?: boolean;
        readonly crossing?: string;
        readonly others?: readonly { readonly spaceId: SpaceId | null }[];
      }
    | { readonly objectId: string },
): WorldState {
  if ("person" in gone && gone.from !== null)
    state = leavingWay(
      state,
      gone.person,
      gone.from,
      gone.others?.some((body) => body.spaceId === gone.from),
      gone.crossing,
    );
  if (state.lifts === undefined) return state;
  if ("objectId" in gone)
    return withLifts(
      state,
      state.lifts.filter(({ objectId }) => objectId !== gone.objectId),
    );
  const released = new Set<ObjectId>();
  const left = state.lifts.flatMap((lift): Lift[] => {
    const room = gone.others?.length && findEntity(state.entities, lift.objectId)?.spaceId;
    if (room && gone.others?.some(({ spaceId }) => spaceId === room)) return [lift];
    if (includes(lift.bearers, gone.person)) {
      if (gone.leaving && lift.up) released.add(lift.objectId);
      return [];
    }
    if (!includes(lift.asked, gone.person)) return [lift];
    const next = withoutInvitation(lift, gone.person);
    return next.asked.length || next.bearers.length > 1 ? [next] : [];
  });
  if (released.size)
    state = {
      ...state,
      entities: state.entities.map((thing) =>
        released.has(thing.objectId) ? { ...thing, leftOnDeparture: true } : thing,
      ),
    };
  return withLifts(state, left);
}

/** `state` with what `change` makes of a person's own facts; a persona's are those of every body. */
function withPerson(
  state: WorldState,
  person: Holder,
  change: (facts: PersonFacts) => PersonFacts,
): WorldState {
  const missing = () =>
    new DomainValidationError("event.payload.person", "does not reference a person in the world");
  if (person.kind === "character") {
    const character = findEntity(state.entities, person.objectId);
    if (!isCharacter(character)) throw missing();
    const changed: WorldEntity = { ...character, ...change(character) };
    return { ...state, entities: withEntities(state.entities, [[person.objectId, changed]]) };
  }
  const { visitors = [] } = state;
  if (!visitors.some(({ personaId }) => personaId === person.personaId)) throw missing();
  return {
    ...state,
    visitors: visitors.map((body) =>
      body.personaId === person.personaId ? { ...body, ...change(body) } : body,
    ),
  };
}

export function exposed(entity: WorldEntity) {
  return !entity.containment?.containerId && entityIsActive(entity);
}

export function heldAtBody(state: Pick<WorldState, "entities">, body: VisitorBody, id: string) {
  const thing = findEntity(state.entities, id);
  return (
    thing?.spaceId === body.spaceId &&
    exposed(thing) &&
    thing.heldBy?.kind === "persona" &&
    thing.heldBy.personaId === body.personaId
  );
}

/** A lit source carries its physical properties through replay without a visitor policy. */
export const lightProperties = z.strictObject({
  flame: z.boolean(),
  heat: z.boolean(),
  waterSensitive: z.boolean().exactOptional(),
});

export function waterSensitiveLight(thing: WorldEntity) {
  return !!thing.burning && (thing.light?.waterSensitive ?? thing.light?.flame ?? true);
}

export function playerWarmth(state: WorldState) {
  const isAsh = (id: string) => state.elements?.things[id]?.ash === true;
  const fires = new Set<string>();
  for (const thing of state.entities) {
    if (!exposed(thing) || isAsh(thing.objectId)) continue;
    if (
      (thing.burning && (thing.light?.heat ?? true)) ||
      state.elements?.things[thing.objectId]?.heat === "burning"
    )
      fires.add(thing.spaceId);
  }
  return (body: VisitorBody) =>
    !!body.spaceId &&
    (fires.has(body.spaceId) ||
      body.needs?.worn.some((id) => !isAsh(id) && heldAtBody(state, body, id)) === true);
}

export function coldReading(needs: PlayerNeeds, cold: boolean, at: bigint) {
  const previous = needs.thresholds?.cold;
  return cold === (previous?.entered ?? false) ? previous : { entered: cold, at };
}

/** Between clock ticks the last discomfort crossing tells us which bodies are wet enough.
 * Leave unsettled intervals to the elapsed fold, which uses the previous warmth. */
export function recordColdCrossings(state: WorldState): WorldState {
  if (!state.visitors) return state;
  let warm: ReturnType<typeof playerWarmth> | undefined;
  let visitors: VisitorBody[] | undefined;
  for (const [index, body] of state.visitors.entries()) {
    const needs = body.needs;
    if (
      !body.spaceId ||
      !needs ||
      needs.diedBy ||
      needs.integratedAt !== state.simulationTime ||
      !needs.thresholds?.uncomfortable?.entered
    )
      continue;
    warm ??= playerWarmth(state);
    const cold = coldReading(needs, !warm(body), state.simulationTime);
    if (!cold || cold === needs.thresholds.cold) continue;
    visitors ??= [...state.visitors];
    visitors[index] = { ...body, needs: { ...needs, thresholds: { ...needs.thresholds, cold } } };
  }
  return visitors ? { ...state, visitors } : state;
}

/** Cover belongs to the spot. Inventory travels with the persona, even away from another body. */
export function afterBodyPlacement(
  state: Pick<WorldState, "entities">,
  body: VisitorBody,
  moved: boolean,
): VisitorBody {
  if (moved && body.coverId) {
    const { coverId, ...rest } = body;
    body = rest;
  }
  if (!body.needs?.worn.length) return body;
  const worn = body.needs.worn.filter((id) => heldAtBody(state, body, id));
  return worn.length === body.needs.worn.length
    ? body
    : { ...body, needs: { ...body.needs, worn } };
}

/** The world after its bearers took `payload`'s thing through a way. */
export function afterSharedCarry(
  state: WorldState,
  payload: Extract<PersonEventData, { type: "lift.carried" }>["payload"],
): WorldState {
  const { objectId, bearers, fromSpaceId, spaceId, exit, pose, along = [] } = payload;
  const { entities } = state;
  const walking = bearers.flatMap((one) => (one.kind === "character" ? [one.objectId] : []));
  const moved = withContents(entities, [objectId, ...walking, ...along]);
  const changed = new Map<string, WorldEntity>();
  for (const id of moved) {
    const entity = findEntity(entities, id);
    if (entity === undefined) continue;
    if (entity.spaceId !== fromSpaceId)
      throw new DomainValidationError("event.payload.fromSpaceId", "must be the room they leave");
    changed.set(id, goneTo(entity, spaceId, pose));
    // Nobody left behind can still be about what went: whoever chose to go to it chooses anew.
    for (const naming of entitiesNaming(entities, id)) {
      const { selectedAction, ...left } = findEntity(entities, naming)!;
      if (!moved.has(naming) && selectedAction?.targetObjectId === id) changed.set(naming, left);
    }
  }
  const way = { fromSpaceId, spaceId, exit };
  const turns = new Map<string, number>();
  for (const { personaId, turn } of state.visitors ?? [])
    turns.set(personaId, Math.max(turn, turns.get(personaId) ?? 0));
  const placed = { entities: withEntities(entities, changed) };
  const visitors = state.visitors?.map((body): VisitorBody => {
    const { personaId, crossings } = body;
    if (!includes(bearers, personaHolder(personaId))) return body;
    if (body.spaceId !== fromSpaceId) return afterBodyPlacement(placed, body, false);
    const turn = turns.get(personaId)! + 1;
    turns.set(personaId, turn);
    const known = crossings.some(
      (one) => one.fromSpaceId === fromSpaceId && one.spaceId === spaceId && one.exit === exit,
    );
    return afterBodyPlacement(
      placed,
      {
        ...body,
        spaceId,
        turn,
        ...(fromSpaceId !== spaceId && { moves: (body.moves ?? 0) + 1 }),
        ...rememberedPlaces(body, payload.views?.[visitorKey(body)]),
        crossings: known ? crossings : [...crossings, way],
        ...(body.needs && fromSpaceId !== spaceId && { needs: clearExposure(body.needs) }),
      },
      true,
    );
  });
  return {
    ...bearers.reduce((next, person) => leavingWay(next, person, fromSpaceId, false, exit), state),
    ...placed,
    ...(visitors && { visitors }),
  };
}

/** Only an intentional set-down at the site fits loose stock. Replay uses the same act. */
export function fitPart(state: WorldState, objectId: ObjectId, down: boolean): WorldState {
  const part = state.structure?.find((item) => item.id === objectId);
  if (!part?.build || !state.structure) return state;
  const thing = findEntity(state.entities, objectId);
  const { standingAt: _, ...loose } = part;
  const fitted = down && thing?.spaceId === part.build.site ? thing : undefined;
  if (!fitted && !part.standingAt) return state;
  const next = fitted
    ? { ...loose, standingAt: { spaceId: fitted.spaceId, pose: fitted.pose } }
    : loose;
  let entities = state.entities;
  if (fitted?.damage?.fallen) {
    const { fallen: _, ...damage } = fitted.damage;
    entities = withEntities(entities, [[objectId, { ...fitted, damage }]]);
  }
  return { ...state, entities, structure: state.structure.map((p) => (p === part ? next : p)) };
}

/** The state after an event of people, beside its revision and time. */
export function reducePersonEvent(
  state: WorldState,
  event: WorldEvent & PersonEventData,
): WorldState {
  const fail = (path: string, message: string): never => {
    throw new DomainValidationError(`event.payload.${path}`, message);
  };
  if (event.type === "way.released") {
    const { objectId, spaceId, exits } = event.payload;
    const held = heldWays(state, objectId, spaceId);
    if (
      !held.length ||
      held.length !== exits.length ||
      held.some((one, i) => one.exit !== exits[i])
    )
      return fail("exits", "must release the ways held here");
    return withSupport(
      state,
      state.waySupport!.filter((one) => !held.includes(one)),
    );
  }
  if (event.type === "person.learned") {
    const { person, knowHow, source, by } = event.payload;
    return withPerson(state, person, ({ knowHow: known = [], lessons = [] }) => {
      if (known.includes(knowHow)) fail("knowHow", "is known already");
      return {
        knowHow: [...known, knowHow].sort(),
        ...(source &&
          person.kind === "persona" && {
            lessons: [
              ...lessons,
              {
                id: knowHow,
                source,
                ...(by.kind === "read" && { objectId: by.objectId }),
                ...(by.kind === "taught" && { teacher: by.teacher }),
              },
            ],
          }),
      };
    });
  }
  if (event.type === "person.worked") {
    const { person, until } = event.payload;
    if (event.payload.relief) {
      const before = personIn(state, person)?.tiredUntil;
      if (before === undefined || until >= before || until < event.simulationTime)
        fail("until", "must reduce outstanding work");
    } else if (until <= event.simulationTime) fail("until", "must be ahead");
    return withPerson(state, person, () => ({ tiredUntil: until }));
  }
  const { objectId } = event.payload;
  if (event.type === "lift.asked")
    state = replacingRequest(state, event.payload.by, event.payload.person);
  const lift = state.lifts?.find((one) => one.objectId === objectId);
  // A visitor letting go withdraws their promises at the way in the same journal step.
  const withdrawing =
    event.type === "lift.set-down"
      ? event.payload.by
      : event.type === "lift.answered" &&
          !event.payload.agreed &&
          lift &&
          includes(lift.bearers, event.payload.person)
        ? event.payload.person
        : undefined;
  if (withdrawing?.kind === "persona" && state.waySupport) {
    const spaceId = findEntity(state.entities, objectId)?.spaceId;
    if (spaceId)
      state = applyWayFact(state, { action: "way-release", by: withdrawing.personaId, spaceId });
  }
  const others = (state.lifts ?? []).filter((one) => one !== lift);
  const set = (next: Lift) => withLifts(state, [...others, next]);
  switch (event.type) {
    case "lift.asked": {
      const { people, by, person, anew } = event.payload;
      if (sameHolder(by, person)) fail("person", "cannot be whoever asks");
      if (findEntity(state.entities, objectId) === undefined)
        fail("objectId", "does not reference a declared entity");
      const going = anew ? undefined : lift;
      if (going?.up || (going && !includes(going.bearers, by)))
        fail("by", "is no part of that lift");
      if (going && (includes(going.asked, person) || includes(going.bearers, person)))
        fail("person", "is asked already");
      return set({
        objectId,
        people,
        bearers: going?.bearers ?? [by],
        asked: [...(going?.asked ?? []), person],
        invitations: [
          ...(going?.invitations ?? []),
          { by, helper: person, revision: state.revision.toString() },
        ],
        up: false,
      });
    }
    case "lift.answered": {
      const { person, agreed } = event.payload;
      if (lift === undefined || lift.up) return fail("objectId", "is not asked about");
      let remaining = withoutInvitation(lift, person);
      if (withdrawing) {
        for (const ask of lift.invitations ?? [])
          if (sameHolder(ask.by, withdrawing)) remaining = withoutInvitation(remaining, ask.helper);
      }
      const { asked } = remaining;
      // Whoever agreed may think better of it until it is up.
      const agreeing = lift.bearers.filter((one) => !sameHolder(one, person));
      if (!includes(lift.asked, person) && (agreed || agreeing.length === lift.bearers.length))
        return fail("person", "was not asked");
      if (!agreed)
        return agreeing.length === 0 || (asked.length === 0 && agreeing.length === 1)
          ? withLifts(state, others)
          : set({ ...remaining, bearers: agreeing });
      const bearers = [...lift.bearers, person];
      // The last who agrees raises it: `lift.raised` follows in the same command.
      if (bearers.length < lift.people) return set({ ...remaining, bearers });
      const { invitations: _, ...raised } = remaining;
      return set({ ...raised, bearers, asked: [], up: true });
    }
    case "lift.raised":
    case "lift.carried":
    case "lift.set-down": {
      const { bearers } = event.payload;
      if (
        lift === undefined ||
        !lift.up ||
        lift.bearers.length !== bearers.length ||
        !lift.bearers.every((one) => includes(bearers, one))
      )
        return fail("objectId", "is not borne by them");
      if (event.type === "lift.raised") {
        const raised = fitPart(state, objectId, false);
        const thing = findEntity(raised.entities, objectId);
        const visitor = bearers.find((one) => one.kind === "persona");
        if (!thing || (!visitor && !thing.leftOnDeparture && !thing.containment?.containerId))
          return raised;
        const { leftOnDeparture: _left, ...lifted } = thing;
        const { containerId, ...containment } = thing.containment ?? {
          kind: "object",
          capacity: 0,
        };
        const borne = {
          ...lifted,
          ...(thing.containment && { containment }),
          // Whoever bore it off can be asked for it back, as one who carried it alone can.
          ...(visitor && { carriage: carriedFrom(thing, visitor, containerId) }),
        };
        return { ...raised, entities: withEntities(raised.entities, [[objectId, borne]]) };
      }
      if (event.type === "lift.carried")
        return afterSharedCarry(leaveTracks(state, event.payload.tracks), event.payload);
      const released = withLifts(state, others);
      // Only a visitor's placement runs the consent and settlement decision. A resident
      // independently withdrawing from a lift releases the load as loose stock.
      return event.payload.by.kind === "persona" ? fitPart(released, objectId, true) : released;
    }
  }
}

type Carried = Extract<PersonEventData, { type: "lift.carried" }>["payload"];

/** Everything that goes when a thing is carried, by what is outermost: the thing, and its bearers. */
export const carriedAlong = ({ objectId, bearers, along = [] }: Carried): readonly ObjectId[] => [
  objectId,
  ...bearers.flatMap((one) => (one.kind === "character" ? [one.objectId] : [])),
  ...along,
];
