import type { ObjectId } from "@clockgrove/contracts";
import type { WorldBehaviorPolicy, WorldState } from "@clockgrove/domain";
import type { PlaceSeeds } from "./live-world/world-rows.js";
import type { VisitorPlotAction } from "./visitor-plots.js";
import type { VisitorTradeAction } from "./visitor-trades.js";
import type { WorldKernelInput } from "./world.js";

/**
 * What each kind of world command reads, for its registration's `scope`
 * ([live world](../docs/live-world.md#the-place-of-an-act)). A scope reads a payload nobody has
 * validated, and an id that names nothing costs one lookup and adds nothing.
 */
type Payload = Readonly<Record<string, unknown>>;
type Scope = (payload: Payload, input: WorldKernelInput) => PlaceSeeds;

/** Every name in a payload, at any depth: the ids of what a command touches are among them. */
export function namesIn(value: unknown, into: string[] = []): readonly string[] {
  if (typeof value === "string") into.push(value);
  else if (value !== null && typeof value === "object")
    for (const item of Object.values(value)) namesIn(item, into);
  return into;
}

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

/** What someone does where they stand: their room, and the things and people named. */
export const presentScope: Scope = (payload, input) => ({
  things: [...sender(input), ...namesIn(payload)],
});

/** A walk or a passage: the mover's room, and what time changes while they are on their way. */
export const movingScope: Scope = (payload, input) => ({
  ...thingsScope("objectId", "portalId")(payload, input),
  timed: true,
});

/** What time alone changes, wherever it is. */
export const timedScope: Scope = () => ({ timed: true });

/** A choice an actor makes now: their room, what they could choose, and what time has changed. */
export const choiceScope: Scope = (payload, input) => ({
  ...presentScope(payload, input),
  timed: true,
  sought: true,
});

/**
 * Time passing to `targetTime`: what time alone changes, and the room of each actor whose decision
 * falls due on the way. A room only an event on the way leads to is read when it does.
 */
export const passingScope: Scope = (payload, input) => {
  const target = payload.targetTime;
  const due = (Array.isArray(input.schedules) ? (input.schedules as readonly unknown[]) : [])
    .filter(
      (item): item is { readonly dueAt: bigint; readonly payload: { objectId: ObjectId } } => {
        const { dueAt, kind } = (item ?? {}) as { dueAt?: unknown; kind?: unknown };
        return (
          kind === "world.decision" &&
          typeof dueAt === "bigint" &&
          typeof target === "bigint" &&
          dueAt <= target
        );
      },
    )
    .map((item) => item.payload?.objectId);
  return { things: due, timed: true, ...(due.length === 0 ? {} : { sought: true }) };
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

/** An edit an author makes: the things, spaces, components and bindings it names. */
export const authoredScope: Scope = (payload) => {
  const names = namesIn(payload);
  return { things: names, spaces: names, components: names, bindings: names };
};

/** An edit to a region, and so to whatever walks, dwells or opens onto one. */
export const regionScope: Scope = (payload, input) => ({
  ...authoredScope(payload, input),
  regions: true,
});

/** An edit to a relationship, whose ends must both stand in the author's space. */
export const relationshipScope: Scope = (payload, input) => {
  const spaceId = input.branchAuthoringDefinitions?.relationshipSpaceId;
  return {
    things: namesIn(payload),
    spaces: spaceId === undefined ? [] : [spaceId],
  };
};

/** A gift from the pack's seed stock. */
export const seedScope: Scope = (payload, input) => ({
  things: [...namesIn(payload), ...namesIn(input.pack.pack.policy.previewSeedStock)],
});

/** Work on a plot: its plant and, on an open plot, its holders. */
export const plotScope: Scope = (payload, input) => {
  const plot = input.pack.pack.policy.plots?.entries.find((entry) => entry.id === payload.plotId);
  return {
    things: strings([
      payload.actorId,
      payload.granteeActorId,
      payload.fromObjectId,
      payload.toObjectId,
      plot?.plantId,
      plot?.waterObjectId,
      plot?.foodObjectId,
    ]),
  };
};

/** A trade: what the payload names, and what the open offer it answers does. */
export const tradeScope: Scope = (payload, input) => ({
  things: [
    ...namesIn(payload),
    ...namesIn(headerOf(input).trades?.find((offer) => offer.tradeId === payload.tradeId)),
  ],
});

/**
 * What a visitor's act on an open plot or an offer touches: the plant, can and basket of the plot it
 * names and of each plot its parties hold, and everything the act and the offer it answers name.
 */
export function visitorGoods(
  policy: WorldBehaviorPolicy,
  world: Pick<WorldState, "plots" | "trades">,
  personaId: string,
  action: VisitorPlotAction | VisitorTradeAction,
): readonly string[] {
  const names = [personaId, ...namesIn(action)];
  if ("tradeId" in action)
    namesIn(
      world.trades?.find((offer) => offer.tradeId === action.tradeId),
      names,
    );
  const parties = new Set(names);
  const plots = new Set(
    (world.plots ?? [])
      .filter(
        ({ plotId, holderPersonaId }) =>
          parties.has(plotId) || (holderPersonaId !== undefined && parties.has(holderPersonaId)),
      )
      .map(({ plotId }) => plotId),
  );
  for (const plot of policy.plots?.entries ?? [])
    if (plots.has(plot.id))
      names.push(...strings([plot.plantId, plot.waterObjectId, plot.foodObjectId]));
  return names;
}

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
  const policy: WorldBehaviorPolicy = input.pack.pack.policy;
  const referenced = [...(seeds.referenced ?? [])];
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
  if (seeds.timed !== true) return { ...seeds, referenced };
  // While time passes, declared processes fall due and a family may need its refuge.
  for (const process of policy.processes ?? []) {
    const { fromObjectId, toObjectId } = process.command.payload;
    referenced.push(fromObjectId, toObjectId);
  }
  const refuge = policy.utility?.familySafety?.refugeObjectId;
  if (refuge !== undefined) referenced.push(refuge);
  return { ...seeds, referenced };
}
