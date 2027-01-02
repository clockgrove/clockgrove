import type { ObjectId } from "@clockgrove/contracts";
import {
  type Holder,
  sameHolder,
  taskThings,
  tradeParties,
  underWay,
  type WorldBehaviorPolicy,
  type WorldOrder,
  type WorldState,
  workResident,
} from "@clockgrove/domain";
import type { PlaceSeeds } from "./live-world/world-rows.js";
import { compareSchedules, type ScheduledItem } from "./scheduler.js";
import { beforeDeadline, idleInputs, roundDeadline } from "./world/idle.js";
import type { OrderFacts, WorldKernelInput } from "./world/input.js";

/**
 * What each kind of world command reads, for its registration's `scope`
 * ([live world](../docs/live-world.md#the-place-of-an-act)). A scope reads a payload nobody has
 * validated, and an id that names nothing costs one lookup and adds nothing.
 */
type Payload = Readonly<Record<string, unknown>>;
export type Scope = (payload: Payload, input: WorldKernelInput) => PlaceSeeds;

const strings = (values: readonly unknown[]): readonly string[] =>
  values.filter((value): value is string => typeof value === "string");

const sender = (input: WorldKernelInput): readonly string[] => {
  return strings([input.attribution?.effectiveActorId]);
};

/** The header's lists, which the live world's stand-in for its state holds too. */
const headerOf = (input: WorldKernelInput): Partial<WorldState> => input.partition.state;

/** A command that reads and writes the header alone, such as a rule or a policy reference. */
export const headerScope: Scope = () => ({});

/** The things a command names in `fields`, with their rooms. */
export const thingsScope =
  (...fields: readonly string[]): Scope =>
  (payload) => ({ things: strings(fields.map((field) => payload[field])) });

/** Something used up: who has it, and whether whoever sent the command is a thing of the world. */
export const consumeScope: Scope = (payload, input) => ({
  ...thingsScope("objectId", "consumerId")(payload, input),
  referenced: sender(input),
});

/** Something made: who makes it, what it is made from, and what is to hold it. */
export const makeScope: Scope = (payload) => ({
  things: strings([
    payload.actorId,
    payload.intoObjectId,
    ...(Array.isArray(payload.fromObjectIds) ? (payload.fromObjectIds as unknown[]) : []),
  ]),
});

/** A declared rule's turn: what it makes or uses up, and the amount it is counted for. */
export const settleScope: Scope = (payload, input) => ({
  ...thingsScope("objectId")(payload, input),
  referenced: strings([payload.perObjectId]),
});

/**
 * What someone does where they stand: their room, and whether the people and things named are there.
 * What they say, promise or give as a reason is no name of a thing.
 */
export const presentScope: Scope = (payload, input) => ({
  things: sender(input),
  referenced: strings([
    payload.recipientId,
    payload.guideId,
    payload.objectId,
    payload.subjectId,
    payload.placeId,
    payload.destinationId,
  ]),
});

/**
 * An encounter's step: the header, and when it settles the encounter the rooms its outcome sends
 * both parties to, where each stands under whatever shelter covers the spot.
 */
export const confrontationScope: Scope = (payload, input) => {
  const phase = headerOf(input).confrontations?.find(({ id }) => id === payload.id)?.phase;
  if (payload.action === undefined || (phase === "tell" && payload.action === "wait")) return {};
  const outcome = phase === "opening" && payload.action === "act" ? "win" : "lose";
  const declared = input.pack.pack.policy.confrontations?.find(({ id }) => id === payload.id);
  const consequence = declared?.outcomes[outcome];
  return { things: strings([consequence?.playerTo, consequence?.residentTo]) };
};

/** Everyone and everything an order due by `through` may ask about, for the place its step reads. */
const orderReads = (order: WorldOrder, facts: OrderFacts | undefined): readonly string[] => {
  if (!underWay(order)) return [];
  const { carrierId, task, carried, inside, runners } = order;
  const named = task.objectId === undefined ? [] : [task.objectId];
  // What burns may be brought to a dark place by then, from wherever it is now.
  return [carrierId, ...named, ...carried, ...inside, ...runners, ...(facts?.burning ?? [])];
};

/** Each due itinerary needs the participants' rooms, including what others put in their hands. */
function roundThings(input: WorldKernelInput, through: unknown) {
  if (typeof through !== "bigint") return [];
  return (input.search?.map.residentRounds ?? []).flatMap((round) => {
    const cursor = headerOf(input).residentRounds?.find((row) => row.actorId === round.actorId);
    const at = cursor ? roundDeadline(cursor) : BigInt(round.intervalMs);
    if (at === null || at > through) return [];

    return [
      round.actorId,
      ...input.search!.map.spaces.flatMap((room) =>
        room.exits.flatMap((exit) => (exit.requires ? [exit.requires.entityId] : [])),
      ),
      ...(headerOf(input).structure ?? []).map((part) => part.id),
      ...round.steps.flatMap((step) =>
        step.kind === "go" || step.kind === "inspect"
          ? []
          : step.kind === "strike" && step.targetId
            ? [step.objectId, step.targetId]
            : step.kind === "give"
              ? [step.objectId, step.recipientId]
              : step.kind === "swap"
                ? [step.objectId, step.leaveId]
                : [step.objectId],
      ),
    ];
  });
}

/**
 * Whoever has promised to go somewhere by `through`, with what they hold: they go at their time, and
 * what is in any of those goes too. At most the first `most`, in the order they go; and so for whoever
 * carries an order on by then, with what it asks about. A command that does not pass a promise's
 * deadline or an order's next step reads nothing of it.
 */
const goingBy = (input: WorldKernelInput, through: unknown, most?: number): readonly string[] => {
  if (typeof through !== "bigint") return [];
  const { promises = [], orders = [] } = headerOf(input);
  return [
    ...orders.flatMap((order) =>
      order.nextAt !== null && order.nextAt <= through ? orderReads(order, input.orderFacts) : [],
    ),
    ...promises
      .filter(({ task, deadline }) => task !== undefined && deadline <= through)
      .sort(
        (left, right) =>
          Number(left.deadline > right.deadline) - Number(left.deadline < right.deadline),
      )
      .slice(0, most)
      .flatMap(taskThings),
  ];
};

/**
 * What ends with the claims that lapse by `through`, at most the first `most` in the order they do: a
 * room that would clear is read whole, since one something lies in stays. A plot's crop, which may
 * start again, is among what time alone changes, a claimed thing is read itself, and the rest of a
 * claim is in the header.
 */
const lapsingBy = (
  input: WorldKernelInput,
  place: "space" | "thing",
  through: unknown,
  most?: number,
): readonly string[] =>
  typeof through !== "bigint"
    ? []
    : (headerOf(input).claims ?? [])
        .filter(({ deadline }) => deadline <= through)
        .sort(
          (left, right) =>
            Number(left.deadline > right.deadline) - Number(left.deadline < right.deadline),
        )
        .slice(0, most)
        .flatMap((claim) =>
          claim.place === place && (place === "thing" || claim.standing === "clears")
            ? [claim.id]
            : [],
        );

/**
 * What each open offer names, whose it is and where it goes, for a command that passes time: an offer
 * whose goods are lost ends as it passes. Its parties are actors, who are read anyway.
 */
const offeredGoods = (input: WorldKernelInput): readonly string[] =>
  strings(
    (headerOf(input).trades ?? []).flatMap(({ give, want, receiveObjectId }) => [
      give.objectId,
      want.objectId,
      receiveObjectId,
    ]),
  );

/**
 * A walk or a passage: the mover's room, and what time changes while they are on their way, which is
 * at most one decision interval (`movement.passed-time`).
 */
export const movingScope: Scope = (payload, input) => {
  const { simulationTime } = headerOf(input);
  const through =
    simulationTime === undefined
      ? undefined
      : simulationTime + input.pack.pack.policy.decisionIntervalMs;
  return {
    things: [...strings([payload.objectId, payload.portalId]), ...roundThings(input, through)],
    named: [...goingBy(input, through), ...lapsingBy(input, "thing", through)],
    referenced: offeredGoods(input),
    spaces: lapsingBy(input, "space", through),
    timed: true,
  };
};

/** A door opened or shut: a passage, and where whoever does it stands (`character.at-door`). */
export const doorScope: Scope = (payload, input) => ({
  ...movingScope(payload, input),
  referenced: [...sender(input), ...offeredGoods(input)],
});

/** What a character does where it stands that moves nothing: itself, and what it turns to. */
export const gestureScope: Scope = (payload, input) => ({
  referenced: [...sender(input), ...strings([payload.towardId])],
});

/** The personas in the world's lifts: whether each lift holds is asked of where they stand. */
// package-export
export const liftingPersonas = ({ lifts = [] }: Partial<Pick<WorldState, "lifts">>) => [
  ...new Set(
    lifts.flatMap(({ bearers, asked }) =>
      [...bearers, ...asked].flatMap((one) => (one.kind === "persona" ? [one.personaId] : [])),
    ),
  ),
];

/**
 * A character going to another room: the room it leaves, and what goes along, wherever that is kept.
 * The walks this ends are settled as a walk is. A force mark needs the destination and its light.
 */
export const goingScope: Scope = (payload, input) => ({
  ...(headerOf(input).fastenings?.forceEvents && {
    spaces: strings([
      payload.toSpaceId,
      ...(input.people?.policy.spaces
        .filter(
          (room) =>
            typeof payload.toSpaceId === "string" && room.lights?.includes(payload.toSpaceId),
        )
        .map((room) => room.id) ?? []),
    ]),
  }),
  things: sender(input),
  named: strings(Array.isArray(input.along) ? input.along : []),
  personas: liftingPersonas(headerOf(input)),
  timed: true,
});

/** What a character does with others: its room, whoever is asked or taught, and all who lift. */
export const togetherScope: Scope = (payload, input) => {
  const asked = strings([payload.toId, payload.personId]);
  return {
    things: sender(input),
    referenced: strings([...asked, payload.objectId]),
    personas: [...asked, ...liftingPersonas(headerOf(input))],
  };
};

/** What time alone changes, wherever it is, for a command that settles it now and passes no time. */
export const timedScope: Scope = () => ({ timed: true });

/**
 * Whether one of those who decide has a trace that lists the world's food, water and shelters. That
 * of a resident lists only what it perceives or has evidence of. Work bindings are
 * individual references, so choosing an errand need not materialize a distant room.
 */
const soughtBy = (input: WorldKernelInput, deciders: readonly unknown[]): PlaceSeeds =>
  strings(deciders).some((id) => workResident(input.pack.pack.policy, id) === undefined)
    ? { sought: true }
    : {};

/** A choice made now: the room of whoever makes it, what they could choose, and what time has changed. */
const choiceOf = (
  payload: Payload,
  input: WorldKernelInput,
  deciders: readonly string[],
): PlaceSeeds => ({
  things: [...deciders, ...strings([payload.objectId])],
  referenced: strings([
    (payload.proposal as { targetObjectId?: unknown } | null | undefined)?.targetObjectId,
  ]),
  timed: true,
  ...soughtBy(input, deciders),
});

/** A choice proposed for whoever sends it. */
export const choiceScope: Scope = (payload, input) => choiceOf(payload, input, sender(input));

/** A scheduled decision: the choice, and what time brings on the way to when it falls due. */
export const dueChoiceScope: Scope = (payload, input) => {
  const { scheduleId } = (input.input as { scheduled?: { scheduleId?: unknown } }).scheduled ?? {};
  const item = (
    input.schedules as readonly ScheduledItem<{ readonly objectId?: unknown } | undefined>[]
  ).find(({ id }) => id === scheduleId);
  const choice = choiceOf(payload, input, strings([item?.payload?.objectId]));
  return {
    ...choice,
    things: [...(choice.things ?? []), ...roundThings(input, item?.dueAt)],
    referenced: [...(choice.referenced ?? []), ...offeredGoods(input)],
    named: [...goingBy(input, item?.dueAt), ...lapsingBy(input, "thing", item?.dueAt)],
    spaces: lapsingBy(input, "space", item?.dueAt),
  };
};

/**
 * Time passing to `targetTime`: what time alone changes, and the room of each actor whose decision
 * falls due on the way, in the order they are dispatched and no more than the step may decide, and
 * whoever goes as they promised and each room whose claim lapses, no more than the step may tell of. A room only an event on the way
 * leads to is read when it does.
 */
export const passingScope: Scope = (payload, input) => {
  const named = idleInputs.get(input)?.named;
  if (named)
    return { [beforeDeadline]: true, named, ...(named.length && { flames: true as const }) };
  const target = payload.targetTime;
  const [maxInputs, maxEvents] = [payload.maxInputs, payload.maxEvents].map((bound) =>
    typeof bound === "number" && bound >= 0 ? bound : 0,
  ) as [number, number];
  const due = (Array.isArray(input.schedules) ? (input.schedules as readonly unknown[]) : [])
    .filter((item): item is ScheduledItem<{ readonly objectId: ObjectId }> => {
      const { dueAt, kind } = (item ?? {}) as { dueAt?: unknown; kind?: unknown };
      return (
        kind === "world.decision" &&
        typeof dueAt === "bigint" &&
        typeof target === "bigint" &&
        dueAt <= target
      );
    })
    .sort(compareSchedules)
    .slice(0, Math.min(maxInputs, maxEvents))
    .map((item) => item.payload?.objectId);
  return {
    things: [...due, ...roundThings(input, target)],
    named: [...goingBy(input, target, maxEvents), ...lapsingBy(input, "thing", target, maxEvents)],
    referenced: offeredGoods(input),
    spaces: lapsingBy(input, "space", target, maxEvents),
    timed: true,
    ...soughtBy(input, due),
  };
};

/** A thing made: its room, what is to hold it, and whether its id is taken. */
export const createScope: Scope = (payload) => {
  const object = (payload.object ?? {}) as {
    readonly objectId?: unknown;
    readonly spatial?: { readonly spaceId?: unknown } | null;
    readonly containment?: { readonly containerId?: unknown } | null;
  };
  return {
    things: strings([object.objectId, object.containment?.containerId]),
    spaces: strings([object.spatial?.spaceId]),
  };
};

/** The id a payload gives as itself or, for something that already exists, as `{ id }`. */
const named = (value: unknown): unknown =>
  value !== null && typeof value === "object" ? (value as { readonly id?: unknown }).id : value;

/** An edit an author makes to a thing, or to one of its components: what it is and goes into. */
export const authoredScope: Scope = (payload) => {
  const id = named(payload.id);
  return {
    things: strings([
      payload.target === "component" ? undefined : id,
      named(payload.entityId),
      named(payload.locationId),
      named(payload.toLocationId),
    ]),
    spaces: strings(
      [payload.spaceId, payload.toSpaceId, payload.fromSpaceId].map((space) => named(space)),
    ),
    components: strings([payload.target === "component" ? id : undefined]),
  };
};

/** An edit to an asset binding, and the thing it binds, which it only names. */
export const bindingScope: Scope = (payload) => ({
  bindings: strings([named(payload.id)]),
  referenced: strings([named(payload.subjectId)]),
});

/** An edit to a region, and so to whatever is in it, and whatever walks, dwells or opens onto one. */
export const regionScope: Scope = (payload) => ({
  spaces: strings([named(payload.id)]),
  regions: true,
});

/** An edit to a relationship, whose ends must both stand in the author's space. */
export const relationshipScope: Scope = (payload, input) => ({
  referenced: strings([named(payload.fromId), named(payload.toId)]),
  spaces: strings([input.branchAuthoringDefinitions?.relationshipSpaceId]),
});

/** A gift from the pack's seed stock. */
export const seedScope: Scope = (payload, input) => {
  const stock = input.pack.pack.policy.previewSeedStock;
  return { things: strings([named(payload.entityId), stock?.food, stock?.water]) };
};

/**
 * Work on a plot: its plant and, on an open plot, its holders. Whoever is let use it is only asked
 * about.
 */
export const plotScope: Scope = (payload, input) => {
  const plot = input.pack.pack.policy.plots?.entries.find((entry) => entry.id === payload.plotId);
  return {
    things: strings([
      payload.actorId,
      payload.fromObjectId,
      payload.toObjectId,
      plot?.plantId,
      plot?.waterObjectId,
      plot?.foodObjectId,
    ]),
    referenced: strings([payload.granteeActorId]),
  };
};

/** The holders an offer moves goods between. */
const offered = (offer: unknown): readonly string[] => {
  const { give, want, receiveObjectId } = (offer ?? {}) as Readonly<
    Record<"give" | "want" | "receiveObjectId", unknown>
  >;
  const held = (side: unknown) => (side as { readonly objectId?: unknown } | undefined)?.objectId;
  return strings([held(give), held(want), receiveObjectId]);
};

/** The plant and the holder of `kind` on the open plot a visitor holds, where their goods are. */
const visitorGood = (input: WorldKernelInput, personaId: unknown, kind: unknown) => {
  if (typeof personaId !== "string") return [];
  const held = headerOf(input).plots?.find((plot) => plot.holderPersonaId === personaId)?.plotId;
  const plot = input.pack.pack.policy.plots?.entries.find(({ id }) => id === held);
  return strings([plot?.plantId, kind === "water" ? plot?.waterObjectId : plot?.foodObjectId]);
};

/**
 * An offer made, taken back or turned down: who does it and, for a new one, the holders they name.
 * No goods move, so whom it is made to, the holder it asks goods of and, for a visitor's goods, the
 * plot they belong to are only asked about.
 */
export const offerScope: Scope = (payload, input) => {
  const { give, want, receiveObjectId, toPersonaId } = payload;
  const { kind } = (want ?? {}) as { readonly kind?: unknown };
  return {
    things: [...strings([payload.actorId]), ...offered({ give, receiveObjectId })],
    referenced: [
      ...strings([payload.toActorId]),
      ...offered({ want }),
      ...visitorGood(input, toPersonaId, kind),
    ],
  };
};

/** What is in the hands of any of `parties`, for a command whose caller read it. */
const heldByParties = (input: WorldKernelInput, parties: readonly Holder[]): readonly string[] =>
  (input.people?.possessions ?? []).flatMap(({ objectId, holder }) =>
    parties.some((one) => sameHolder(one, holder)) ? [objectId] : [],
  );

/** An offer accepted: the holders and people it names, and the holder its goods go into. */
export const acceptScope: Scope = (payload, input) => {
  const open = headerOf(input).trades?.find((offer) => offer.tradeId === payload.tradeId);
  return {
    things: [
      ...strings([payload.actorId]),
      ...offered(payload),
      ...offered(open),
      ...strings([open !== undefined && "actorId" in open ? open.actorId : undefined]),
      ...strings([open !== undefined && "toActorId" in open ? open.toActorId : undefined]),
    ],
    // What each side carries already counts against what it can take by hand.
    named: open === undefined ? [] : heldByParties(input, Object.values(tradeParties(open))),
    // A visitor stops wearing what they hand over.
    personas: strings([open !== undefined && "personaId" in open ? open.personaId : undefined]),
  };
};

/**
 * What a visitor's act on an open plot or an offer touches: the plant, can and basket of the plot it
 * names and, for an offer made or accepted, of each plot its parties hold, with the holders of the
 * offer accepted. Any other act on an offer moves no goods, and whoever is let help on a plot is only
 * a name. A party, and the source a can is filled at, is read with what it carries.
 */
// package-export
export function visitorGoods(
  policy: WorldBehaviorPolicy,
  world: Pick<WorldState, "plots" | "trades">,
  personaId: string,
  asked: Readonly<Record<string, unknown>>,
): { readonly things: readonly string[]; readonly named: readonly string[] } {
  const open =
    asked.kind === "trade-accept"
      ? world.trades?.find((offer) => offer.tradeId === asked.tradeId)
      : undefined;
  const offer = (open ?? {}) as Readonly<Record<string, unknown>>;
  const trading = asked.kind === "trade-offer" || asked.kind === "trade-accept";
  const parties = new Set(
    strings([
      personaId,
      asked.to,
      offer.personaId,
      offer.toPersonaId,
      offer.actorId,
      offer.toActorId,
    ]),
  );
  const plots = new Set(
    (world.plots ?? [])
      .filter(
        ({ plotId, holderPersonaId }) =>
          plotId === asked.plotId ||
          (trading && holderPersonaId !== undefined && parties.has(holderPersonaId)),
      )
      .map(({ plotId }) => plotId),
  );
  const goods = (policy.plots?.entries ?? [])
    .filter(({ id }) => plots.has(id))
    .flatMap((plot) => strings([plot.plantId, plot.waterObjectId, plot.foodObjectId]));
  return {
    things: [...goods, ...offered(open)],
    named: [...parties, ...strings([asked.sourceObjectId])],
  };
}

/**
 * What stopping a walk reads beside the walker's room, for a visitor's act that stops one: what time
 * changes, and what every command's checks ask about.
 */
// package-export
export const visitorStops = (
  policy: WorldBehaviorPolicy,
  schedules: WorldKernelInput["schedules"],
): PlaceSeeds =>
  commonSeeds({ pack: { pack: { policy } }, schedules } as WorldKernelInput, { timed: true });

/** Work on a surface: whoever does it, and the thing the surface is on. */
export const surfaceScope: Scope = (payload, input) => {
  const zones = input.pack.pack.policy.surfaces?.zones;
  const host = zones?.find((zone) => zone.id === payload.zoneId)?.host;
  return {
    things: strings([payload.actorId]),
    referenced: host?.kind === "object" ? [host.objectId] : [],
  };
};

/**
 * What every command reads besides its own scope: the things its whole-queue and whole-list checks
 * ask about. Every actor and portal, and the scripted cognition's targets, are read with any place.
 */
export function commonSeeds(input: WorldKernelInput, seeds: PlaceSeeds): PlaceSeeds {
  if (seeds[beforeDeadline]) return seeds;
  if (input.passages?.fastenings) seeds = { ...seeds, fastenings: input.passages.fastenings };
  const policy: WorldBehaviorPolicy = input.pack.pack.policy;
  const referenced = [...(seeds.referenced ?? [])];
  const work = policy.utility?.work;
  if (work && input.search && seeds.timed) {
    for (const worker of work.residents)
      referenced.push(
        ...strings([
          worker.restObjectId,
          worker.storeObjectId,
          ...(worker.supplyObjectIds ?? []),
          ...(worker.sellerObjectIds ?? []),
        ]),
      );
    for (const job of work.kinds)
      if (job.act === "amount.make" || job.act === "resource.transfer")
        referenced.push(...strings([job.targetObjectId]));
    for (const listing of policy.shops?.listings ?? []) referenced.push(listing.stockId);
    for (const entry of input.learnedCognition?.entries ?? [])
      referenced.push(entry.targetObjectId);
    for (const report of input.learnedCognition?.whereabouts ?? []) referenced.push(report.thingId);
    for (const room of input.search.map.spaces)
      for (const exit of room.exits) if (exit.requires) referenced.push(exit.requires.entityId);
  }
  for (const room of input.passages?.spaces ?? input.search?.map.spaces ?? [])
    for (const when of room.darkWhen ?? []) if ("thing" in when) referenced.push(when.thing);
  // The queue is checked whole, so each thing a scheduled item names is read.
  for (const item of Array.isArray(input.schedules)
    ? (input.schedules as readonly unknown[])
    : []) {
    const id = (item as { readonly payload?: { readonly objectId?: unknown } | null } | null)
      ?.payload?.objectId;
    if (typeof id === "string") referenced.push(id);
  }
  // Confrontations are checked whole: each origin, and each place an outcome sends someone to.
  for (const declaration of policy.confrontations ?? []) {
    referenced.push(declaration.at);
    for (const outcome of Object.values(declaration.outcomes))
      referenced.push(outcome.playerTo, outcome.residentTo);
  }
  // Which food an actor believes in decides whether it can still seek it.
  for (const list of [input.learnedCognition?.entries, input.learnedCognition?.contradicted])
    for (const entry of Array.isArray(list) ? list : [])
      if (typeof entry?.targetObjectId === "string") referenced.push(entry.targetObjectId);
  // Whether a character acting by its own rule still can is asked of every such act.
  if (input.byCharacter) referenced.push(...sender(input));
  const steps = input.search?.map.playerNeeds?.harmSteps;
  if (steps?.deepWater || steps?.collapse) seeds = { ...seeds, allVisitors: true };
  // A resident can give on any advance, even when no scheduled decision falls due.
  // Shop and barter checks also need the other piles across which they reserve stock.
  const debts = input.partition?.state.deliveries?.filter(
    (d) => d.acceptedAt !== undefined && d.debtor.kind === "character",
  );
  if (debts?.length) {
    const parties = debts.flatMap((d) => [d.debtor, d.creditor]);
    const sellers = new Set<string>(
      debts.flatMap(({ debtor }) => (debtor.kind === "character" ? [debtor.objectId] : [])),
    );
    seeds = {
      ...seeds,
      things: [
        ...(seeds.things ?? []),
        ...parties.flatMap((who) => (who.kind === "character" ? [who.objectId] : [])),
      ],
      personas: [
        ...(seeds.personas ?? []),
        ...parties.flatMap((who) => (who.kind === "persona" ? [who.personaId] : [])),
      ],
      named: [
        ...(seeds.named ?? []),
        ...(policy.shops?.listings ?? []).flatMap((row) =>
          sellers.has(row.actorId) ? [row.stockId] : [],
        ),
      ],
    };
  }
  if (seeds.timed !== true) return { ...seeds, referenced };
  // A joint load occupies its bearers only while everyone is still there.
  // visitorStops supplies only the schedule and policy.
  const lifts = input.partition?.state.lifts;
  if (lifts?.length) {
    seeds = { ...seeds, personas: [...(seeds.personas ?? []), ...liftingPersonas({ lifts })] };
    for (const lift of lifts) {
      referenced.push(lift.objectId);
      for (const bearer of lift.bearers)
        if (bearer.kind === "character") referenced.push(bearer.objectId);
    }
  }
  // Where a due actor believes a thing to be, and where it is to have it, are places it may choose.
  const whereabouts: unknown = input.learnedCognition?.whereabouts;
  for (const { placeId } of [
    ...(Array.isArray(whereabouts) ? whereabouts : []),
    ...(policy.utility?.wants ?? []),
  ])
    if (typeof placeId === "string") referenced.push(placeId);
  if (input.search?.map.residentRounds?.length)
    seeds = {
      ...seeds,
      flames: true,
      ...(input.search.map.playerNeeds?.harmSteps && { allVisitors: true }),
    };
  // While time passes, declared processes fall due and a family may need its refuge.
  for (const { command } of policy.processes ?? [])
    if (command.type === "amount.settle") {
      const { objectId, perObjectId } = command.payload;
      referenced.push(objectId, ...strings([perObjectId]));
    } else referenced.push(command.payload.fromObjectId, command.payload.toObjectId);
  const groups = policy.utility?.familySafety ?? [];
  for (const group of groups) referenced.push(group.refugeObjectId);
  for (const { when } of [...groups, ...(policy.utility?.work?.kinds ?? [])])
    if (typeof when?.source === "object") referenced.push(when.source.objectId);
  return { ...seeds, referenced };
}
