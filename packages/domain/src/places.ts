// package-export: *

import type {
  EventId,
  ObjectId,
  SimTimeMs,
  SpaceId,
  SpatialFrameId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import { DomainValidationError } from "./actor-process.js";
import type { AuthoredAssetBinding } from "./changesets/entity.js";
import { isCharacterText, withoutExchangesOf } from "./characters.js";
import { isInitialCommons } from "./commons.js";
import type {
  EcologyPerishableState,
  EcologyPlantState,
  EcologyState,
  EcologyWaterState,
} from "./ecology/ecology.js";
import type { ThingElements, WorldElements } from "./elements.js";
import { entitiesNaming, findEntity, withEntities } from "./entity-list.js";
import { together } from "./faults.js";
import type { LifecycleEntry } from "./lifecycle/lifecycle.js";
import { orderThings, underWay } from "./orders.js";
import type { Owner } from "./ownership.js";
import { openLifts, withoutLiftsOf } from "./people.js";
import { goneTo, withContents } from "./relocation.js";
import type { SemanticPose } from "./spatial.js";
import type { StancesState } from "./stances.js";
import type { SurfaceCarried } from "./surface.js";
import { type VisitorBody, type VisitorIdentity, visitorKey } from "./visitor-body.js";
import type { WellbeingEntry } from "./wellbeing/wellbeing.js";
import type {
  WorldBehaviorPack,
  WorldBehaviorPolicy,
  WorldEntity,
  WorldEvent,
  WorldState,
} from "./world.js";

// A world of many places ([places](../../../docs/protocols/places.md)): what a pack declares, the
// part of the world each place starts with, and what a traveller takes from one to another.

/** Spaces that run together, with one owner, one order and one record. */
export interface PlaceDeclaration {
  readonly placeId: string;
  /** In order; the first names the place's owner. */
  readonly spaces: readonly string[];
}

/** Which place of its world a state is; absent from a world that is one place. */
export interface PlaceOfWorld {
  readonly placeId: string;
  /** The first declared place takes the inputs of the whole world and hands them on. */
  readonly first?: true;
}

const fail = (path: string, message: string): never => {
  throw new DomainValidationError(path, message);
};

const isName = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 512 && value.trim() === value;

const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

export function validatePlaceDeclarations(
  value: unknown,
): asserts value is readonly PlaceDeclaration[] {
  if (!Array.isArray(value) || value.length === 0)
    return fail("policy.places", "expected at least one place");
  const places = new Set<string>();
  const spaces = new Set<string>();
  together<void>((attempt) => {
    for (const [index, place] of (value as unknown[]).entries())
      attempt(() => {
        const path = `policy.places[${index}]`;
        if (typeof place !== "object" || place === null)
          return fail(path, "expected placeId and spaces");
        const bad = (at: string, message: string) => attempt(() => fail(`${path}${at}`, message));
        if (Object.keys(place).length !== 2) bad("", "expected placeId and spaces");
        const { placeId, spaces: own, ...others } = place as Record<string, unknown>;
        if (!isName(placeId) || places.has(placeId)) bad(".placeId", "must be unique");
        else places.add(placeId);
        if (!Array.isArray(own) || own.length === 0) bad(".spaces", "expected at least one space");
        else
          for (const [at, space] of (own as unknown[]).entries())
            if (!isName(space) || spaces.has(space))
              bad(`.spaces[${at}]`, "a space is in one place, once");
            else spaces.add(space);
        for (const key of Object.keys(others)) bad(`.${key}`, "expected placeId and spaces");
      });
  });
}

/** The place a space is in; `undefined` where the pack declares none or not this space. */
export function placeOfSpace(
  policy: Pick<WorldBehaviorPolicy, "places">,
  spaceId: string,
): PlaceDeclaration | undefined {
  return policy.places?.find(({ spaces }) => spaces.includes(spaceId));
}

const policies = new WeakMap<WorldBehaviorPolicy, Map<string, WorldBehaviorPolicy>>();

/**
 * The policy as one place runs it: the processes, surfaces, exchanges, plots and encounters whose
 * records the place holds. Which those are is settled at birth, so it is worked out once.
 */
export function policyOfPlace(
  policy: WorldBehaviorPolicy,
  state: Pick<
    WorldState,
    "place" | "processes" | "surfaces" | "boundaryExchanges" | "plots" | "confrontations"
  >,
): WorldBehaviorPolicy {
  const { place } = state;
  if (place === undefined) return policy;
  const known = policies.get(policy) ?? new Map<string, WorldBehaviorPolicy>();
  policies.set(policy, known);
  let own = known.get(place.placeId);
  if (own === undefined) {
    const held = <T>(items: readonly T[] | undefined, id: (item: T) => string) =>
      new Set(items?.map(id));
    const processes = held(state.processes, ({ processId }) => processId);
    const zones = held(state.surfaces?.zones, ({ zoneId }) => zoneId);
    const exchanges = held(state.boundaryExchanges, ({ boundaryId }) => boundaryId);
    const plots = held(state.plots, ({ plotId }) => plotId);
    const encounters = held(state.confrontations, ({ id }) => id);
    own = Object.freeze({
      ...policy,
      ...(policy.processes && {
        processes: policy.processes.filter(({ id }) => processes.has(id)),
      }),
      ...(policy.surfaces && {
        surfaces: {
          ...policy.surfaces,
          zones: policy.surfaces.zones.filter(({ id }) => zones.has(id)),
        },
      }),
      ...(policy.boundaryExchanges && {
        boundaryExchanges: policy.boundaryExchanges.filter(({ id }) => exchanges.has(id)),
      }),
      ...(policy.plots && {
        plots: {
          ...policy.plots,
          entries: policy.plots.entries.filter(({ id }) => plots.has(id)),
        },
      }),
      ...(policy.confrontations && {
        confrontations: policy.confrontations.filter(({ id }) => encounters.has(id)),
      }),
    });
    known.set(place.placeId, own);
  }
  return own;
}

const packs = new WeakMap<WorldBehaviorPack, Map<string, WorldBehaviorPack>>();

/** The pack as one place runs it: the same pack, with `policyOfPlace`'s policy. */
export function packOfPlace(
  pack: WorldBehaviorPack,
  state: Parameters<typeof policyOfPlace>[1],
): WorldBehaviorPack {
  const { place } = state;
  if (place === undefined) return pack;
  const known = packs.get(pack) ?? new Map<string, WorldBehaviorPack>();
  packs.set(pack, known);
  let own = known.get(place.placeId);
  if (own === undefined) {
    own = Object.freeze({ ...pack, policy: policyOfPlace(pack.policy, state) });
    known.set(place.placeId, own);
  }
  return own;
}

/** Whether `value` holds one of `ids` as a text anywhere in it, outside the fields `except` names. */
function names(value: unknown, ids: ReadonlySet<string>, except: readonly string[] = []): boolean {
  if (typeof value === "string") return ids.has(value);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => !except.includes(key) && names(item, ids));
}

/** Every text in `value`. */
function* textsOf(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  else if (value !== null && typeof value === "object")
    for (const item of Object.values(value)) yield* textsOf(item);
}

/** A space of the world and the frame it is laid out on. */
export interface SpaceFrame {
  readonly spaceId: string;
  readonly frameId: string;
}

/** One place's part of a world, and the ids of the actors in it. */
export interface PlacePart {
  readonly declaration: PlaceDeclaration;
  readonly state: WorldState;
}

/**
 * A world's first state as one state per declared place. Each keeps the world's ids; the caller gives
 * it its partition. Throws where a thing or record of the world spans two places.
 */
export function splitIntoPlaces(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  spaces: readonly SpaceFrame[],
): readonly PlacePart[] {
  const { places } = policy;
  if (places === undefined) return fail("policy.places", "the pack declares no places");
  const placeOf = new Map<string, number>();
  const put = (id: string, place: number) => placeOf.set(id, place);
  const known = new Map(spaces.map(({ spaceId, frameId }) => [spaceId, frameId]));
  for (const [index, place] of places.entries())
    for (const [at, spaceId] of place.spaces.entries()) {
      const frameId = known.get(spaceId);
      if (frameId === undefined)
        return fail(`policy.places[${index}].spaces[${at}]`, "is no space of the pack");
      put(`space:${spaceId}`, index);
      put(`frame:${frameId}`, index);
      known.delete(spaceId);
    }
  const [missing] = known.keys();
  if (missing !== undefined) return fail("policy.places", `space ${missing} is in no place`);
  const frame = (frameId: string): number =>
    placeOf.get(`frame:${frameId}`) ?? fail("policy.places", `frame ${frameId} is in no place`);
  const thing = (objectId: string): number | undefined => placeOf.get(`thing:${objectId}`);
  for (const entity of state.entities)
    put(
      `thing:${entity.objectId}`,
      placeOf.get(`space:${entity.spaceId}`) ??
        fail("policy.places", `${entity.objectId} stands in no place`),
    );
  for (const region of state.spatialRegions ?? [])
    put(`region:${region.regionId}`, frame(region.frameId));
  /** The one place everything `value` names is in: the first where it names nothing placed. */
  const placeNamedBy = (path: string, value: unknown): number => {
    const found = new Set<number>();
    for (const text of textsOf(value))
      for (const kind of ["thing", "space", "region", "frame"]) {
        const at = placeOf.get(`${kind}:${text}`);
        if (at !== undefined) {
          found.add(at);
          break;
        }
      }
    if (found.size > 1) return fail(path, "spans two places");
    return [...found][0] ?? 0;
  };
  const checked = <T>(path: string, items: readonly T[] | undefined, id: (item: T) => string) =>
    new Map(items?.map((item) => [id(item), placeNamedBy(`${path}[${id(item)}]`, item)]));
  const processes = checked("policy.processes", policy.processes, ({ id }) => id);
  const zones = checked("policy.surfaces.zones", policy.surfaces?.zones, ({ id }) => id);
  const exchanges = checked("policy.boundaryExchanges", policy.boundaryExchanges, ({ id }) => id);
  const plots = checked("policy.plots.entries", policy.plots?.entries, ({ id }) => id);
  const encounters = checked("policy.confrontations", policy.confrontations, ({ id }) => id);
  for (const { objectId, locationId, containment, selectedAction, useCondition } of state.entities)
    placeNamedBy(`state.entities[${objectId}]`, [
      objectId,
      locationId,
      containment,
      selectedAction?.targetObjectId,
      selectedAction?.thingId,
      useCondition?.lead,
    ]);
  for (const { objectId, gestation } of state.lifecycle?.entries ?? [])
    placeNamedBy(`state.lifecycle.entries[${objectId}]`, [objectId, gestation?.coParentId]);
  // What holds a building up stands with it.
  for (const { id, restsOn, joinedTo } of state.structure ?? [])
    placeNamedBy(`state.structure[${id}]`, [id, restsOn, joinedTo]);
  for (const { frameId, parentFrameId } of state.spatialFrames)
    if (parentFrameId !== undefined && frame(frameId) !== frame(parentFrameId))
      fail(`state.spatialFrames[${frameId}].parentFrameId`, "spans two places");
  // A seller, the stock and what its price goes by are read together, in one place.
  for (const [index, { actorId, stockId, pricing, tillId }] of policy.shops?.listings.entries() ??
    [])
    placeNamedBy(`policy.shops.listings[${index}]`, [actorId, stockId, pricing?.inputId, tillId]);
  for (const [index, offer] of policy.shops?.playerOffers?.entries() ?? [])
    placeNamedBy(`policy.shops.playerOffers[${index}]`, [
      offer.actorId,
      offer.tillId,
      "receiveId" in offer ? offer.receiveId : undefined,
    ]);
  for (const { id, objectId, to, fastened } of state.elements?.ties ?? [])
    if (fastened) placeNamedBy(`state.elements.ties[${id}]`, [objectId, to]);
  if (
    (state.commons && !isInitialCommons(state.commons)) ||
    state.games ||
    state.exchanges ||
    state.orders ||
    state.deliveries ||
    state.limitUsage ||
    state.stalls ||
    state.saleStories ||
    state.quoteRevisions ||
    state.visitors ||
    state.privateHoldings ||
    state.fastenings ||
    state.pursuits ||
    state.residentRounds?.some((row) => row.index !== 0 || row.completedLap || row.nextAt === null)
  )
    fail("state", "a world is divided before anyone has played in it");

  return places.map((declaration, index) => {
    const here = <T>(items: readonly T[], place: (item: T) => number | undefined): T[] =>
      items.filter((item) => (place(item) ?? 0) === index);
    const held = <K extends keyof WorldState>(
      key: K,
      place: (item: never) => number | undefined,
    ): Partial<WorldState> =>
      state[key] === undefined
        ? {}
        : { [key]: here(state[key] as readonly unknown[], place as (item: unknown) => number) };
    const byThing = ({ objectId }: { readonly objectId: string }) => thing(objectId);
    const entries = state.lifecycle && here(state.lifecycle.entries, byThing);
    const lineage = state.lifecycle?.lineage;
    const { ecology, elements, stances, surfaces, wellbeing } = state;
    const inSpace = (id: string) => placeOf.get(`space:${id}`);
    const { waters: bodies, ...material } = elements ?? {};
    const waters = here(bodies ?? [], ({ spaceId }) => inSpace(spaceId));
    const own: WorldState = {
      ...withPromisesOf(state, (id) => (thing(id) ?? 0) === index),
      place: Object.freeze({
        placeId: declaration.placeId,
        ...(index === 0 && { first: true as const }),
      }),
      spatialFrames: here(state.spatialFrames, ({ frameId }) => frame(frameId)),
      ...held("spatialRegions", ({ frameId }: { frameId: string }) => frame(frameId)),
      ...held("anchorGraphs", ({ frameId }: { frameId: string }) => frame(frameId)),
      entities: here(state.entities, byThing),
      ...held("residentRounds", ({ actorId }: { actorId: string }) => thing(actorId)),
      ...held("processes", ({ processId }: { processId: string }) => processes.get(processId)),
      ...held("boundaryExchanges", ({ boundaryId }: { boundaryId: string }) =>
        exchanges.get(boundaryId),
      ),
      ...held("plots", ({ plotId }: { plotId: string }) => plots.get(plotId)),
      ...held("claims", ({ place, id }: { place: string; id: string }) =>
        place === "plot" ? plots.get(id) : place === "thing" ? thing(id) : inSpace(id),
      ),
      ...held("trades", (trade) => placeNamedBy("state.trades", trade)),
      ...held("promises", (promise) => placeNamedBy("state.promises", promise)),
      ...held("confrontations", ({ id }: { id: string }) => encounters.get(id)),
      ...held("confrontationMemories", ({ id }: { id: string }) => encounters.get(id)),
      ...held("structuralRelationships", (relation) =>
        placeNamedBy("state.structuralRelationships", relation),
      ),
      ...held("lifts", byThing),
      ...held("holdsFor", byThing),
      ...held("waySupport", ({ spaceId }: { spaceId: string }) => inSpace(spaceId)),
      ...held("structure", ({ id }: { id: string }) => thing(id)),
      ...held("assetBindings", ({ subjectId }: { subjectId: string }) => thing(subjectId)),
      ...(wellbeing && { wellbeing: { ...wellbeing, entries: here(wellbeing.entries, byThing) } }),
      ...(stances && {
        stances: stancesWhere(stances, (actorId) => (thing(actorId) ?? 0) === index),
      }),
      ...(surfaces && {
        surfaces: {
          zones: here(surfaces.zones, ({ zoneId }) => zones.get(zoneId)),
          carried: here(surfaces.carried, byThing),
        },
      }),
      ...(elements && {
        elements: {
          ...(material as WorldElements),
          ...(waters.length > 0 && { waters }),
          // Kept where no water moves too: what goes on from there to a flooded place may float.
          ...(elements.masses && {
            masses: here(elements.masses, ([id]) => thing(id)).sort(byMass),
          }),
          ...(elements.ties && {
            ties: here(elements.ties, ({ objectId }) => thing(objectId)).sort(byFuel),
          }),
          fuels: here(elements.fuels, ({ id }) => thing(id)).sort(byFuel),
          things: Object.fromEntries(
            here(Object.entries(elements.things), ([id]) => thing(id)),
          ) as WorldElements["things"],
          ...(elements.fixedSkies && {
            fixedSkies: here(elements.fixedSkies, ([id]) => inSpace(id)),
          }),
          covered: here(elements.covered, inSpace),
          water: here(elements.water, ([id]) => inSpace(id)),
          spilled: here(elements.spilled, ({ spaceId }) => inSpace(spaceId)),
        },
      }),
      ...(ecology && {
        ecology: {
          ...ecology,
          // A place lists these by id, since those who come and go keep no order a pack gave.
          perishables: here(ecology.perishables, byThing).sort(byId),
          plants: here(ecology.plants, byThing).sort(byId),
          ...(ecology.waterHolders && {
            waterHolders: here(ecology.waterHolders, byThing).sort(byId),
          }),
        },
      }),
      ...(state.lifecycle && {
        lifecycle: {
          households: [...new Set(entries!.map(({ householdId }) => householdId))].sort(compare),
          entries: entries!,
          ...(lineage && index === 0 && { lineage }),
        },
      }),
    };
    for (const key of [
      "spatialRegions",
      "anchorGraphs",
      "lifts",
      "holdsFor",
      "structure",
      "waySupport",
    ] as const)
      if (own[key]?.length === 0) delete (own as Partial<Record<typeof key, unknown>>)[key];
    return { declaration, state: own };
  });
}

const byId = (left: { readonly objectId: string }, right: { readonly objectId: string }): number =>
  compare(left.objectId, right.objectId);

const byFuel = (left: { readonly id: string }, right: { readonly id: string }): number =>
  compare(left.id, right.id);

function withPromisesOf(state: WorldState, keep: (id: string) => boolean): WorldState {
  if (!state.keptPromises) return state;
  const { keptPromises, ...other } = state;
  const ids = keptPromises.filter(keep);
  return ids.length ? { ...other, keptPromises: ids } : other;
}

/** What ended or closed the stances of the characters `whose` picks. */
const stancesWhere = (
  { ended, closed }: StancesState,
  whose: (actorId: string) => boolean,
): StancesState => ({
  ended: ended.filter(({ actorId }) => whose(actorId)),
  closed: closed.filter(({ actorId }) => whose(actorId)),
});
type Mass = NonNullable<WorldElements["masses"]>[number];

const byMass = ([left]: Mass, [right]: Mass): number => compare(left, right);

/** Things on the way, with every record of theirs that their place kept, as they left it. */
export interface PlaceCargo {
  readonly limitUsage?: WorldState["limitUsage"];
  readonly saleStories?: WorldState["saleStories"];
  readonly residentRounds?: WorldState["residentRounds"];
  /** A refused round crossing resumes at the exit it tried. */
  readonly roundReturn?: NonNullable<WorldState["residentRounds"]>[number];
  readonly keptPromises?: readonly string[];
  readonly entities: readonly WorldEntity[];
  readonly wellbeing?: readonly WellbeingEntry[];
  readonly lifecycle?: readonly LifecycleEntry[];
  readonly perishables?: readonly EcologyPerishableState[];
  readonly plants?: readonly EcologyPlantState[];
  readonly waterHolders?: readonly EcologyWaterState[];
  readonly carried?: readonly SurfaceCarried[];
  /** What the pack says of what they are made of, and how wet, hot or full each is. */
  readonly elements?: readonly PlaceCargoElement[];
  /** What they weigh and what is tied to them, in a world whose water moves. */
  readonly masses?: NonNullable<WorldElements["masses"]>;
  readonly ties?: NonNullable<WorldElements["ties"]>;
  readonly assetBindings?: readonly AuthoredAssetBinding[];
  /** How the lids and ties on them stand, by fastening, where an act has changed one. */
  readonly latches?: Latches;
  readonly forceEvents?: Readonly<Record<string, string>>;
  /** What they have heard that ended a stance of theirs or closed a subject. */
  readonly stances?: StancesState;
  /** The player on the way, as they stood; what they hold is among the things. */
  readonly visitor?: VisitorBody;
  readonly companions?: readonly (Pick<PlayerCrossing, "as" | "memberSpaceId"> & {
    readonly body: VisitorBody;
  })[];
  readonly lifts?: WorldState["lifts"];
  /** When each living actor was next to decide. */
  readonly decisions?: readonly { readonly objectId: ObjectId; readonly dueAt: SimTimeMs }[];
}

type Latches = NonNullable<WorldState["fastenings"]>["latches"];

export interface PlaceCargoElement {
  readonly fuel: WorldElements["fuels"][number];
  readonly state: ThingElements;
}

/** A player's own way to another place. */
export interface PlayerCrossing {
  /** Who they are there, by the membership they hold of the place. */
  readonly as: VisitorIdentity;
  /** The room that membership is of: the same IDs in another room are another membership. */
  readonly memberSpaceId: SpaceId;
  readonly exit: string;
}

export interface PlaceDeparture {
  /** Only a trusted recall answer returns the root to its first placement. */
  readonly recall?: true;
  /** Visitor key retained at departure for compensation if arrival fails. */
  readonly wornBy?: string;
  /** The party was already exposed when it left the source partition. */
  readonly fromDeepWater?: true;
  readonly tracks?: readonly import("./footprints.js").Track[];
  /** The traveller; the rest of the cargo is inside it or goes along with it. */
  readonly objectId?: ObjectId;
  /** The traveller, when a player goes: their body is in the cargo, and what they take goes along. */
  readonly player?: PlayerCrossing;
  readonly along?: readonly ObjectId[];
  /** The passage selected for a resident walking under its own power. */
  readonly residentExit?: string;
  readonly fromPlaceId: string;
  readonly fromSpaceId: SpaceId;
  readonly toPlaceId: string;
  readonly toSpaceId: SpaceId;
  readonly toFrameId: SpatialFrameId;
  readonly reason: string;
  readonly cargo: PlaceCargo;
}

/** Which departure an arrival, a refusal or a return answers. */
interface AnswersDeparture {
  /** The traveller; absent when it is a player, whom the departure names. */
  readonly objectId?: ObjectId;
  readonly departureEventId: EventId;
}

export type PlaceEventData =
  /** The traveller is on the way. This event is also the message to the other place. */
  | Readonly<{ type: "place.departed"; payload: PlaceDeparture }>
  | Readonly<{
      type: "place.arrived";
      payload: AnswersDeparture & {
        readonly tracks?: readonly import("./footprints.js").Track[];
        readonly departedAt: SimTimeMs;
        readonly fromPlaceId: string;
        readonly fromSpaceId: SpaceId;
        readonly spaceId: SpaceId;
        readonly pose: SemanticPose;
        readonly player?: PlayerCrossing;
        readonly cargo: PlaceCargo;
      };
    }>
  /** The other place cannot take them; `check` says why. Nothing changes there. */
  | Readonly<{
      type: "place.refused";
      payload: AnswersDeparture & { readonly fromPlaceId: string; readonly check: string };
    }>
  /** Refused elsewhere, they stand again where they left from. */
  | Readonly<{
      type: "place.returned";
      payload: AnswersDeparture & {
        readonly departedAt: SimTimeMs;
        readonly refusalEventId: EventId;
        readonly wornBy?: string;
        readonly check: string;
        /** The room a player was on the way to, which they come back from. */
        readonly fromSpaceId?: SpaceId;
        readonly cargo: PlaceCargo;
      };
    }>;

export const PLACE_EVENT_TYPES = Object.freeze([
  "place.departed",
  "place.arrived",
  "place.refused",
  "place.returned",
] as const satisfies readonly PlaceEventData["type"][]);

/**
 * What in the place's own business names one of `moving`, who cannot leave while it does; `undefined`
 * when nothing does.
 */
export function heldInPlace(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  moving: ReadonlySet<string>,
  party: ReadonlySet<string> = new Set(),
): string | undefined {
  const { plots, surfaces } = policy;
  const business: readonly (readonly [string, unknown, (readonly string[])?])[] = [
    ["process", policy.processes?.map(({ command }) => command.payload)],
    ["surface", surfaces?.zones.map(({ host }) => host)],
    ["exchange", policy.boundaryExchanges],
    ["trade", state.trades],
    ["hold", state.holdsFor?.filter(({ agreed }) => agreed).map(({ objectId }) => objectId)],
    ["promise", state.promises],
    ["stall fee", policy.shops?.stallFees?.map((row) => row.tillId)],
    [
      "stall",
      state.stalls
        ?.filter((row) => !row.until || BigInt(row.until) > state.simulationTime)
        .map(({ stockId, tillId }) => [stockId, tillId]),
    ],
    ["encounter", state.confrontations?.filter(({ phase }) => phase !== "win" && phase !== "lose")],
    ["relationship", state.structuralRelationships],
    ["order", state.orders?.filter(underWay).map(orderThings)],
    [
      "lift",
      openLifts(state).filter(
        ({ up, objectId, bearers }) =>
          up &&
          !(
            party.size &&
            moving.has(objectId) &&
            bearers.every((one) =>
              one.kind === "persona" ? party.has(one.personaId) : moving.has(one.objectId),
            )
          ),
      ),
    ],
    ["claim", state.claims?.filter(({ place }) => place === "thing").map(({ id }) => id)],
    ["structure", state.structure?.map(({ id }) => id)],
    ["plot", plots?.water],
    // Whoever keeps a plot may go and come back; what grows and is stored there may not.
    ...(plots?.entries ?? []).map((plot) => ["plot", { ...plot, ownerActorId: "" }] as const),
  ];
  const found = business.find(([, value]) => names(value, moving));
  if (found !== undefined) return found[0];
  // A birth records both parents, so until it one goes only with the other.
  if (
    state.lifecycle?.entries.some(
      ({ objectId, gestation }) =>
        gestation?.coParentId != null && moving.has(objectId) !== moving.has(gestation.coParentId),
    )
  )
    return "gestation";
  for (const id of moving)
    if (findEntity(state.entities, id)?.portal !== undefined) return "portal";
  return state.entities.some(
    ({ objectId, useCondition }) =>
      !moving.has(objectId) && useCondition?.lead !== undefined && moving.has(useCondition.lead),
  )
    ? "lead"
    : undefined;
}

/** `moving` with every record of theirs, resting: no walk, shelter, choice or search goes with them. */
export function cargoOf(
  state: WorldState,
  moving: ReadonlySet<string>,
  decisions: NonNullable<PlaceCargo["decisions"]>,
  /** The fastenings the pack puts on one of them. */
  fastenings: readonly string[] = [],
  /** The whole party as it stood, including instructions needed on a return. */
  player?: VisitorBody,
  companions?: PlaceCargo["companions"],
): PlaceCargo {
  const { ecology, elements, wellbeing, lifecycle, surfaces, assetBindings } = state;
  const theirs = <T extends { readonly objectId: string }>(items: readonly T[] | undefined) =>
    items?.filter(({ objectId }) => moving.has(objectId)) ?? [];
  const visitors = new Set([
    player?.personaId,
    ...(companions ?? []).map((row) => row.body.personaId),
  ] as (string | undefined)[]);
  const records = {
    limitUsage:
      state.limitUsage?.filter(({ person }) =>
        "actorId" in person ? moving.has(person.actorId) : visitors.has(person.personaId),
      ) ?? [],
    keptPromises: state.keptPromises?.filter((id) => moving.has(id)) ?? [],
    lifts: theirs(openLifts(state).filter(({ up }) => up)),
    wellbeing: theirs(wellbeing?.entries),
    lifecycle: theirs(lifecycle?.entries),
    perishables: theirs(ecology?.perishables),
    plants: theirs(ecology?.plants),
    waterHolders: theirs(ecology?.waterHolders),
    carried: theirs(surfaces?.carried),
    elements:
      elements?.fuels
        .filter(({ id }) => moving.has(id))
        .map((fuel) => ({ fuel, state: elements.things[fuel.id]! })) ?? [],
    masses: elements?.masses?.filter(([id]) => moving.has(id)) ?? [],
    ties: theirs(elements?.ties),
    assetBindings: assetBindings?.filter(({ subjectId }) => moving.has(subjectId)) ?? [],
    saleStories: state.saleStories?.filter(({ actorId }) => moving.has(actorId)) ?? [],
    residentRounds: state.residentRounds?.filter(({ actorId }) => moving.has(actorId)) ?? [],
    decisions: theirs(decisions),
  };
  const latches = Object.entries(state.fastenings?.latches ?? {}).filter(([id]) =>
    fastenings.includes(id),
  );
  const forceEvents = Object.entries(state.fastenings?.forceEvents ?? {}).filter(([id]) =>
    fastenings.includes(id),
  );
  const stances = state.stances && stancesWhere(state.stances, (actorId) => moving.has(actorId));
  return {
    entities: [...moving].sort(compare).map((id) => {
      const entity = findEntity(state.entities, id);
      if (entity === undefined) return fail("event.payload.cargo", `${id} is not here`);
      return goneTo(entity, entity.spaceId, entity.pose);
    }),
    ...(Object.fromEntries(
      Object.entries(records).filter(([, items]) => items.length > 0),
    ) as Partial<PlaceCargo>),
    ...(forceEvents.length && { forceEvents: Object.fromEntries(forceEvents) }),
    ...(latches.length > 0 && { latches: Object.fromEntries(latches) }),
    ...(stances && (stances.ended.length > 0 || stances.closed.length > 0) && { stances }),
    ...(player && { visitor: player }),
    ...(companions?.length && { companions }),
  };
}

/**
 * No time passes for whoever is on the way, so what is recorded of them against the clock moves on
 * by how long that was: nothing of theirs falls due before they are anywhere.
 */
function settledAt(cargo: PlaceCargo, by: bigint): PlaceCargo {
  if (by === 0n) return cargo;
  const on = <T extends bigint | null>(time: T): T => (time === null ? time : time + by) as T;
  const integrated = <T extends { readonly integratedAt: bigint }>(record: T): T => ({
    ...record,
    integratedAt: on(record.integratedAt),
  });
  const each = <K extends keyof PlaceCargo>(
    key: K,
    change: (item: never) => unknown,
  ): Partial<PlaceCargo> =>
    cargo[key] === undefined
      ? {}
      : { [key]: (cargo[key] as readonly unknown[]).map(change as (item: unknown) => unknown) };
  const { visitor } = cargo;
  const rested = (body: VisitorBody) => ({
    ...body,
    ...(body.needs && { needs: integrated(body.needs) }),
    ...(body.tiredUntil !== undefined && { tiredUntil: on(body.tiredUntil) }),
  });
  return {
    ...cargo,
    ...(cargo.residentRounds && {
      residentRounds: cargo.residentRounds.map((cursor) => ({
        ...cursor,
        nextAt: on(cursor.nextAt),
        ...(cursor.retryAt !== undefined && { retryAt: on(cursor.retryAt) }),
      })),
    }),
    ...(visitor && { visitor: rested(visitor) }),
    ...(cargo.companions && {
      companions: cargo.companions.map((one) => ({ ...one, body: rested(one.body) })),
    }),
    entities: cargo.entities.map((entity) => ({
      ...entity,
      ...(entity.actor && { actor: integrated(entity.actor) }),
      ...(entity.tiredUntil !== undefined && { tiredUntil: on(entity.tiredUntil) }),
    })),
    ...each("wellbeing", integrated),
    ...each("plants", integrated),
    ...each("waterHolders", integrated),
    ...each("perishables", (entry: EcologyPerishableState) => ({
      ...entry,
      arrivedAt: on(entry.arrivedAt),
    })),
    ...each("lifecycle", (entry: LifecycleEntry) => ({
      ...entry,
      bornAt: entry.bornAt + by,
      lastBirthAt: on(entry.lastBirthAt),
      gestation: entry.gestation && {
        ...entry.gestation,
        conceivedAt: on(entry.gestation.conceivedAt),
        dueAt: on(entry.gestation.dueAt),
      },
      death: entry.death && { ...entry.death, diedAt: on(entry.death.diedAt) },
    })),
  };
}

/** What a player brings, as theirs by the persona they use where they come to. */
function broughtBy(cargo: PlaceCargo, as: VisitorIdentity): PlaceCargo {
  const { visitor } = cargo;
  if (visitor === undefined) return cargo;
  const names = new Map([
    [visitor.personaId, as.personaId],
    ...(cargo.companions ?? []).map((one) => [one.body.personaId, one.as.personaId] as const),
  ]);
  const theirs = <T extends Owner>(one: T): T =>
    one.kind === "persona" && names.has(one.personaId)
      ? { ...one, personaId: names.get(one.personaId)! }
      : one;
  return {
    ...cargo,
    ...(cargo.limitUsage && {
      limitUsage: cargo.limitUsage.map((row) => {
        if ("actorId" in row.person) return row;
        const personaId = names.get(row.person.personaId as WorldPersonaId);
        return personaId ? { ...row, person: { personaId } } : row;
      }),
    }),
    visitor: { ...visitor, ...as },
    ...(cargo.companions && {
      companions: cargo.companions.map((one) => ({ ...one, body: { ...one.body, ...one.as } })),
    }),
    ...(cargo.lifts && {
      lifts: cargo.lifts.map((lift) => ({ ...lift, bearers: lift.bearers.map(theirs) })),
    }),
    entities: cargo.entities.map((entity) => ({
      ...entity,
      ...(entity.heldBy && { heldBy: theirs(entity.heldBy) }),
      ...(entity.carriage?.last &&
        names.has(entity.carriage.last) && {
          carriage: { ...entity.carriage, last: names.get(entity.carriage.last)! },
        }),
      ...(entity.ownership?.owner && {
        ownership: { ...entity.ownership, owner: theirs(entity.ownership.owner) },
      }),
    })),
  };
}

/**
 * The state with the player at `threshold`, the room they come from: the transition recorded next
 * takes them in. Whoever has been here before still knows what they found here.
 */
function withVisitor(
  state: WorldState,
  visitor: VisitorBody | undefined,
  threshold: SpaceId | undefined,
): WorldState {
  if (visitor === undefined || threshold === undefined) return state;
  const key = visitorKey(visitor);
  const others = state.visitors?.filter((other) => visitorKey(other) !== key) ?? [];
  const known = state.visitors?.find((other) => visitorKey(other) === key);
  if (known !== undefined && (known.spaceId !== null || known.steppedOut !== undefined))
    fail("event.payload.cargo.visitor", "is already here");
  const ways = new Set<string>();
  const crossings = [...(known?.crossings ?? []), ...visitor.crossings].filter((way) => {
    const name = JSON.stringify([way.fromSpaceId, way.spaceId, way.exit]);
    return !ways.has(name) && ways.add(name);
  });
  const { stallTerm: _local, ...traveller } = visitor;
  const body: VisitorBody = {
    ...traveller,
    ...(known?.stallTerm && { stallTerm: known.stallTerm }),
    ...(known?.stallPaidOnce && { stallPaidOnce: true }),
    spaceId: threshold,
    turn: Math.max(visitor.turn, known?.turn ?? 0),
    discoveries: [...new Set([...(known?.discoveries ?? []), ...visitor.discoveries])],
    ...(known?.touchFinds && {
      touchFinds: [...new Set([...known.touchFinds, ...(visitor.touchFinds ?? [])])],
    }),
    crossings,
  };
  return {
    ...state,
    visitors: [...others, body].sort((left, right) => compare(visitorKey(left), visitorKey(right))),
  };
}

/** `items` with `added`, in the order `sort` gives; a record already there is refused. */
function joined<T>(
  items: readonly T[],
  added: readonly T[] | undefined,
  sort: (left: T, right: T) => number,
  path: string,
): readonly T[] {
  if (added === undefined) return items;
  const all = [...items, ...added].sort(sort);
  if (all.some((item, index) => index > 0 && sort(all[index - 1]!, item) >= 0))
    fail(path, "a record of theirs is already here");
  return all;
}

/** The state with the cargo in it, each thing in `spaceId` at `pose`, or where it was without one. */
function withCargo(
  state: WorldState,
  cargo: PlaceCargo,
  to?: { readonly spaceId: SpaceId; readonly pose: SemanticPose },
): WorldState {
  const at = "event.payload.cargo";
  for (const { objectId } of cargo.entities)
    if (findEntity(state.entities, objectId) !== undefined)
      fail(`${at}.entities`, `${objectId} is already here`);
  const { ecology, elements, wellbeing, lifecycle, surfaces } = state;
  const kept = (records: readonly unknown[] | undefined, held: unknown): void => {
    if (records !== undefined && held === undefined) fail(at, "this place keeps no such record");
  };
  kept(cargo.wellbeing, wellbeing);
  kept(cargo.lifecycle, lifecycle);
  kept(cargo.perishables ?? cargo.plants, ecology);
  kept(cargo.waterHolders, ecology?.waterHolders);
  kept(cargo.carried, surfaces);
  kept(cargo.elements, elements);
  kept(cargo.masses, elements?.masses);
  kept(cargo.ties, elements?.ties);
  const nextEcology: EcologyState | undefined = ecology && {
    ...ecology,
    perishables: joined(ecology.perishables, cargo.perishables, byId, `${at}.perishables`),
    plants: joined(ecology.plants, cargo.plants, byId, `${at}.plants`),
    ...(ecology.waterHolders && {
      waterHolders: joined(ecology.waterHolders, cargo.waterHolders, byId, `${at}.waterHolders`),
    }),
  };
  return {
    ...state,
    ...(cargo.limitUsage && { limitUsage: [...(state.limitUsage ?? []), ...cargo.limitUsage] }),
    ...(cargo.saleStories && { saleStories: [...(state.saleStories ?? []), ...cargo.saleStories] }),
    ...(cargo.residentRounds && {
      residentRounds: joined(
        state.residentRounds ?? [],
        cargo.residentRounds,
        (a, b) => compare(a.actorId, b.actorId),
        at + ".residentRounds",
      ),
    }),
    ...(cargo.keptPromises && {
      keptPromises: joined(
        state.keptPromises ?? [],
        cargo.keptPromises,
        compare,
        `${at}.keptPromises`,
      ),
    }),
    ...(cargo.lifts && { lifts: joined(state.lifts ?? [], cargo.lifts, byId, `${at}.lifts`) }),
    entities: withEntities(
      state.entities,
      cargo.entities.map((entity) => [
        entity.objectId,
        to === undefined ? entity : goneTo(entity, to.spaceId, to.pose),
      ]),
    ),
    ...(nextEcology && { ecology: nextEcology }),
    ...(elements &&
      (cargo.elements ?? cargo.masses ?? cargo.ties) && {
        elements: {
          ...elements,
          ...(elements.masses && {
            masses: joined(elements.masses, cargo.masses, byMass, `${at}.masses`),
          }),
          ...(elements.ties && { ties: joined(elements.ties, cargo.ties, byFuel, `${at}.ties`) }),
          fuels: joined(
            elements.fuels,
            cargo.elements?.map(({ fuel }) => fuel),
            byFuel,
            `${at}.elements`,
          ),
          things: {
            ...elements.things,
            ...Object.fromEntries(
              (cargo.elements ?? []).map(({ fuel, state: one }) => [fuel.id, one]),
            ),
          },
        },
      }),
    ...(wellbeing && {
      wellbeing: {
        ...wellbeing,
        entries: joined(wellbeing.entries, cargo.wellbeing, byId, `${at}.wellbeing`),
      },
    }),
    ...(lifecycle && {
      lifecycle: {
        ...lifecycle,
        households: [
          ...new Set([
            ...lifecycle.households,
            ...(cargo.lifecycle ?? []).map(({ householdId }) => householdId),
          ]),
        ].sort(compare),
        entries: joined(lifecycle.entries, cargo.lifecycle, byId, `${at}.lifecycle`),
      },
    }),
    ...(surfaces && {
      surfaces: {
        ...surfaces,
        carried: joined(
          surfaces.carried,
          cargo.carried,
          (left, right) => byId(left, right) || compare(left.channel, right.channel),
          `${at}.carried`,
        ),
      },
    }),
    ...(cargo.assetBindings && {
      assetBindings: joined(
        state.assetBindings ?? [],
        cargo.assetBindings,
        (left, right) => compare(left.bindingId, right.bindingId),
        `${at}.assetBindings`,
      ),
    }),
    ...(cargo.latches && {
      fastenings: {
        ...state.fastenings,
        braces: state.fastenings?.braces ?? [],
        latches: { ...state.fastenings?.latches, ...cargo.latches },
        ...(cargo.forceEvents && {
          forceEvents: { ...state.fastenings?.forceEvents, ...cargo.forceEvents },
        }),
      },
    }),
    ...(cargo.stances && {
      stances: {
        ended: [...(state.stances?.ended ?? []), ...cargo.stances.ended],
        closed: [...(state.stances?.closed ?? []), ...cargo.stances.closed],
      },
    }),
  };
}

/** The state without the cargo's things and their records. */
function withoutCargo(state: WorldState, cargo: PlaceCargo): WorldState {
  const gone = new Set<string>(cargo.entities.map(({ objectId }) => objectId));
  const stay = <T extends { readonly objectId: string }>(items: readonly T[]) =>
    items.some(({ objectId }) => gone.has(objectId))
      ? items.filter(({ objectId }) => !gone.has(objectId))
      : items;
  const changed = new Map<string, WorldEntity | undefined>();
  for (const id of gone) {
    if (findEntity(state.entities, id) === undefined)
      fail("event.payload.cargo.entities", `${id} is not here`);
    changed.set(id, undefined);
    // Whoever chose to go to it chooses anew.
    for (const naming of entitiesNaming(state.entities, id)) {
      if (gone.has(naming)) continue;
      const { selectedAction, ...left } = findEntity(state.entities, naming)!;
      if (selectedAction?.targetObjectId === id) changed.set(naming, left);
    }
  }
  const { ecology, elements, wellbeing, lifecycle, surfaces, assetBindings } = state;
  const { limitUsage, saleStories, ...remaining } = withPromisesOf(state, (id) => !gone.has(id));
  const leaving = new Set<string | undefined>([
    cargo.visitor?.personaId,
    ...(cargo.companions ?? []).map((row) => row.body.personaId),
  ]);
  const usage = limitUsage?.filter(({ person }) =>
    "actorId" in person ? !gone.has(person.actorId) : !leaving.has(person.personaId),
  );
  const stories = saleStories?.filter((row) => !gone.has(row.actorId));
  let next: WorldState = {
    ...remaining,
    ...(usage?.length && { limitUsage: usage }),
    ...(stories?.length && { saleStories: stories }),
    entities: withEntities(state.entities, changed),
    ...(ecology && {
      ecology: {
        ...ecology,
        perishables: stay(ecology.perishables),
        plants: stay(ecology.plants),
        ...(ecology.waterHolders && { waterHolders: stay(ecology.waterHolders) }),
      },
    }),
    ...((cargo.elements ?? cargo.masses ?? cargo.ties) &&
      elements && {
        elements: {
          ...elements,
          ...(elements.masses && { masses: elements.masses.filter(([id]) => !gone.has(id)) }),
          ...(elements.ties && { ties: stay(elements.ties) }),
          fuels: elements.fuels.filter(({ id }) => !gone.has(id)),
          things: Object.fromEntries(
            Object.entries(elements.things).filter(([id]) => !gone.has(id)),
          ) as WorldElements["things"],
        },
      }),
    ...(wellbeing && { wellbeing: { ...wellbeing, entries: stay(wellbeing.entries) } }),
    ...(lifecycle && { lifecycle: { ...lifecycle, entries: stay(lifecycle.entries) } }),
    ...(surfaces && { surfaces: { ...surfaces, carried: stay(surfaces.carried) } }),
    ...(assetBindings?.some(({ subjectId }) => gone.has(subjectId)) && {
      assetBindings: assetBindings.filter(({ subjectId }) => !gone.has(subjectId)),
    }),
    ...(cargo.latches &&
      state.fastenings && {
        fastenings: {
          ...state.fastenings,
          ...(cargo.forceEvents && {
            forceEvents: Object.fromEntries(
              Object.entries(state.fastenings.forceEvents ?? {}).filter(
                ([id]) => !Object.hasOwn(cargo.forceEvents!, id),
              ),
            ),
          }),
          latches: Object.fromEntries(
            Object.entries(state.fastenings.latches).filter(
              ([id]) => !Object.hasOwn(cargo.latches!, id),
            ),
          ),
        },
      }),
    ...(cargo.stances &&
      state.stances && { stances: stancesWhere(state.stances, (actorId) => !gone.has(actorId)) }),
    // Whoever it was looking for is in this place, so the trail ends here.
    ...(state.pursuits && { pursuits: stay(state.pursuits) }),
    ...(state.residentRounds && {
      residentRounds: state.residentRounds.filter(({ actorId }) => !gone.has(actorId)),
    }),
  };
  for (const { objectId } of cargo.entities)
    next = withoutLiftsOf(withoutExchangesOf(next, objectId), { objectId });
  return next;
}

/** What a crossing changes of a place, beside its revision and time. */
export function reducePlaceCrossing(
  state: WorldState,
  event: WorldEvent & PlaceEventData,
): WorldState {
  const { objectId } = event.payload;
  if (state.place === undefined) return fail("state.place", "this world is one place");
  if (event.type === "place.refused") {
    if (!isName(event.payload.check)) fail("event.payload.check", "expected a reason");
    return state;
  }
  const { cargo } = event.payload;
  const ids = new Set<string>(cargo.entities.map((entity) => entity.objectId));
  const { visitor } = cargo;
  if (
    (objectId === undefined
      ? visitor === undefined
      : visitor !== undefined || !ids.has(objectId)) ||
    ids.size !== cargo.entities.length
  )
    fail("event.payload.cargo", "must hold the traveller, and each thing once");
  if (event.type === "place.departed") {
    const { along = [], fromPlaceId, toPlaceId, reason } = event.payload;
    if (fromPlaceId !== state.place.placeId || toPlaceId === fromPlaceId)
      fail("event.payload.toPlaceId", "must be another place");
    if (!isCharacterText(reason)) fail("event.payload.reason", "expected a line of text");
    const moving = withContents(state.entities, [...(objectId ? [objectId] : []), ...along]);
    if (moving.size !== ids.size || [...moving].some((id) => !ids.has(id)))
      fail("event.payload.cargo", "must be the traveller and all they carry");
    const left = withoutCargo(state, cargo);
    if (!event.payload.recall || !objectId || !left.visitors) return left;
    return {
      ...left,
      visitors: left.visitors.map((body) =>
        body.needs?.worn.includes(objectId)
          ? {
              ...body,
              needs: { ...body.needs, worn: body.needs.worn.filter((id) => id !== objectId) },
            }
          : body,
      ),
    };
  }
  const elapsed = event.simulationTime - event.payload.departedAt;
  if (elapsed < 0n) fail("event.simulationTime", "nobody arrives before they left");
  const retry = event.type === "place.returned" && cargo.roundReturn;
  const settled = settledAt(
    retry
      ? {
          ...cargo,
          residentRounds: cargo.residentRounds?.map((row) =>
            row.actorId === retry.actorId ? retry : row,
          ),
        }
      : cargo,
    elapsed,
  );
  const placeParty = (next: WorldState, party: PlaceCargo) => {
    const threshold = event.payload.fromSpaceId;
    let placed = withVisitor(next, party.visitor, threshold);
    for (const { body } of party.companions ?? []) placed = withVisitor(placed, body, threshold);
    return placed;
  };
  if (event.type === "place.returned") {
    const returned = placeParty(withCargo(state, settled), settled);
    const { wornBy } = event.payload;
    if (!wornBy || !objectId || !returned.visitors) return returned;
    return {
      ...returned,
      visitors: returned.visitors.map((body) =>
        body.needs && visitorKey(body) === wornBy
          ? { ...body, needs: { ...body.needs, worn: [...body.needs.worn, objectId].sort() } }
          : body,
      ),
    };
  }
  const { spaceId, pose, player } = event.payload;
  if ((player === undefined) !== (visitor === undefined))
    fail("event.payload.player", "a body comes with who it is here");
  const brought = player === undefined ? settled : broughtBy(settled, player.as);
  // Only local evidence of traffic can reopen a refused round. Keep its original cadence.
  const { fromPlaceId } = event.payload;
  const residentRounds = state.residentRounds?.map((cursor) => {
    if (
      cursor.waitForPlaceId !== fromPlaceId ||
      findEntity(state.entities, cursor.actorId)?.spaceId !== spaceId
    )
      return cursor;
    const { waitForPlaceId: _, ...ready } = cursor;
    return ready;
  });
  const here = residentRounds ? { ...state, residentRounds } : state;
  return placeParty(withCargo(here, brought, { spaceId, pose }), brought);
}
