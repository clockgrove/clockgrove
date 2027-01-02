import {
  decodeCanonicalNode,
  type InstalledVisitorPolicy,
  plainValue,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import { ContractDecodeError } from "@clockgrove/contracts";
import {
  claimOn,
  type Holder,
  isTradeAmount,
  isVisitorTradeOffer,
  plotHolder,
  type TradeLapsedPayload,
  type TradeMoves,
  type TradeSide,
  timeOfDayAt,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import {
  knownVisitorItem,
  lookAsVisitor,
  type VisitorObserver,
  visitorItemsOf,
} from "@clockgrove/kernel";
import {
  type InstalledWorldResources,
  type PostgreSqlClient,
  withClientTransaction,
} from "@clockgrove/persistence";
import { type AwayReportEvent, plotAwayReport } from "@clockgrove/simulator";
import { decodeResource } from "@clockgrove/world-pack-sdk";

/** Recorded bounds: the journal events one read takes after `since`, and the lines it answers. */
export const PLOT_REPORT_MAX_EVENTS = 4096;
export const PLOT_REPORT_MAX_LINES = 64;

export interface VisitorPlotQuery {
  readonly plotId?: unknown;
  readonly since?: unknown;
}

/** What the reader's own look is made from: where they are, what they carry and what they found. */
export interface VisitorSight {
  readonly policy: Parameters<typeof lookAsVisitor>[0];
  readonly anchor: Parameters<typeof lookAsVisitor>[1];
  readonly possessions: Parameters<typeof lookAsVisitor>[3];
  readonly observer: VisitorObserver;
}

export interface VisitorPlotRead {
  readonly authorization: RuntimeAuthorizationContext;
  readonly scope: {
    readonly tenantId: string;
    readonly worldId: string;
    readonly timelineId: string;
    readonly partitionId: string;
  };
  readonly head: bigint;
  readonly state: WorldState;
  readonly resources: InstalledWorldResources;
  readonly installed: InstalledVisitorPolicy;
  readonly personaId: string;
  readonly sight: VisitorSight;
  /** A persona's public name, as a look shows it. */
  readonly personaName: (personaId: string) => string;
}

type Refusal = { readonly ok: false; readonly error: string; readonly reason: string };

const DECIMAL = /^(0|[1-9][0-9]{0,18})$/u;

/** The installed pack's behavior policy, where it declares one. */
export function behaviorPolicy(
  resources: InstalledWorldResources,
): WorldBehaviorPolicy | undefined {
  for (const { kind, content, path } of resources.resources) {
    if (kind !== "policies") continue;
    const value = decodeResource(content, path) as { type?: unknown; policy?: unknown };
    if (value?.type === "clockgrove.world-behavior-policy")
      return value.policy as WorldBehaviorPolicy;
  }
  return undefined;
}

type FactPayload = {
  readonly simulationTime?: unknown;
  readonly fact?: Readonly<Record<string, unknown>>;
};

type Offer = {
  /** The visitor who made it, or the grower (`actorId`) who did. */
  readonly personaId?: unknown;
  readonly actorId?: unknown;
  readonly give?: {
    readonly objectId?: unknown;
    readonly kind?: unknown;
    readonly quantity?: unknown;
  };
  readonly want?: {
    readonly objectId?: unknown;
    readonly kind?: unknown;
    readonly quantity?: unknown;
  };
  readonly receiveObjectId?: unknown;
};

/**
 * A visitor fact in the shape the away report reads for the matching kernel events. An accepted
 * offer settles as the two transfers and the settlement a grower's acceptance journals, rebuilt
 * from the offer it names (`offers`, by trade id).
 */
function factEvents(payload: FactPayload, offers: ReadonlyMap<string, Offer>): AwayReportEvent[] {
  const fact = payload.fact;
  if (typeof payload.simulationTime !== "string" || !DECIMAL.test(payload.simulationTime))
    return [];
  const simulationTime = BigInt(payload.simulationTime);
  const actorId = fact?.personaId;
  switch (fact?.action) {
    case "plot-claim":
      return [{ type: "plot.claimed", simulationTime, payload: { actorId, plotId: fact.plotId } }];
    case "plot-release":
      return [
        {
          type: "plot.released",
          simulationTime,
          payload: { actorId, plotId: fact.plotId, standing: fact.standing },
        },
      ];
    case "plot-allow":
      return [
        {
          type: "plot.granted",
          simulationTime,
          payload: {
            actorId,
            granteeActorId: fact.helperPersonaId ?? fact.helperActorId,
            plotId: fact.plotId,
            uses: fact.uses,
          },
        },
      ];
    case "plot-water":
      return [
        {
          type: "plot.watered",
          simulationTime,
          payload: { actorId, plotId: fact.plotId, quantity: fact.quantity },
        },
      ];
    case "plot-clear":
      return [{ type: "plot.cleared", simulationTime, payload: { actorId, plotId: fact.plotId } }];
    case "plot-plant":
      return [{ type: "plot.planted", simulationTime, payload: { actorId, plotId: fact.plotId } }];
    case "plot-fill":
    case "plot-harvest":
      return [
        {
          type: "resource.transferred",
          simulationTime,
          payload: {
            actorId,
            fromObjectId: fact.action === "plot-fill" ? fact.fromObjectId : fact.plantId,
            toObjectId: fact.toObjectId,
            kind: fact.action === "plot-fill" ? "water" : "food",
            quantity: fact.quantity,
          },
        },
        ...(fact.seeds === undefined
          ? []
          : [
              {
                type: "plot.seeds-gathered",
                simulationTime,
                payload: { actorId, plotId: fact.plotId, quantity: fact.seeds },
              },
            ]),
      ];
    case "trade-accept": {
      const offer = typeof fact.tradeId === "string" ? offers.get(fact.tradeId) : undefined;
      if (offer === undefined) return [];
      // Food or water traded for something carried by hand goes from or to a plot as any other.
      const { changes } = (fact.moves ?? {}) as Partial<TradeMoves>;
      const poured = changes?.filter(({ type }) => type === "resource.transferred");
      const transfer = (part: Offer["give"], toObjectId: unknown): AwayReportEvent => ({
        type: "resource.transferred",
        simulationTime,
        payload: {
          fromObjectId: part?.objectId,
          toObjectId,
          kind: part?.kind,
          quantity: part?.quantity,
        },
      });
      return [
        ...(poured?.map(({ type, payload }) => ({ type, simulationTime, payload })) ?? [
          transfer(offer.give, fact.receiveObjectId),
          transfer(offer.want, offer.receiveObjectId),
        ]),
        {
          type: "trade.settled",
          simulationTime,
          payload: {
            tradeId: fact.tradeId,
            actorId,
            ...(offer.personaId === undefined
              ? { offererActorId: offer.actorId }
              : { offererPersonaId: offer.personaId }),
            receiveObjectId: fact.receiveObjectId,
            offererReceiveObjectId: offer.receiveObjectId,
          },
        },
      ];
    }
    case "amounts":
      return (Array.isArray(fact.changes) ? fact.changes : [])
        .filter(({ type }) => type === "resource.transferred")
        .map(({ type, payload }) => ({ type, simulationTime, payload }));
    default:
      return [];
  }
}

/** A kernel event as the report reads it, with what a settled trade poured told as transfers of their own. */
function withPoured(event: AwayReportEvent): readonly AwayReportEvent[] {
  const { moves } = (event.type === "trade.settled" ? event.payload : {}) as {
    readonly moves?: TradeMoves;
  };
  const { simulationTime } = event;
  const poured = moves?.changes.flatMap(({ type, payload }) =>
    type === "resource.transferred" ? [{ type, simulationTime, payload }] : [],
  );
  if (!poured) return [event];
  const { moves: _moves, ...settled } = event.payload as Record<string, unknown>;
  return [...poured, { ...event, payload: settled }];
}

/** The payload fields the away report names a party by, and those it names a holder by. */
const PARTY_FIELDS = [
  "actorId",
  "granteeActorId",
  "offererActorId",
  "offererPersonaId",
  "toPersonaId",
];
const HOLDER_FIELDS = [
  "objectId",
  "plantId",
  "plotId",
  "fromObjectId",
  "toObjectId",
  "receiveObjectId",
  "offererReceiveObjectId",
];

/**
 * The open plots a visitor may learn of, and whether each is free to claim: only a plot whose crop
 * grows in a space of the installed visitor policy and whose crop, can and basket are its public
 * entities, so discovery shows no place or thing the author kept from visitors.
 */
export function discoverableOpenPlots(
  policy: WorldBehaviorPolicy | undefined,
  state: WorldState,
  installed: InstalledVisitorPolicy,
) {
  const known = new Set(state.plots?.map((entry) => entry.plotId));
  const spaces = new Set(installed.policy.spaces.map((space) => space.id));
  const entities = new Set(installed.policy.entities.map((entity) => entity.id));
  const placeOf = (id: string) => state.entities.find((value) => value.objectId === id)?.spaceId;
  return (policy?.plots?.entries ?? []).flatMap((entry) => {
    const placeId = placeOf(entry.plantId);
    const visible =
      entry.ownerActorId === undefined &&
      known.has(entry.id) &&
      placeId !== undefined &&
      spaces.has(placeId) &&
      [entry.plantId, entry.waterObjectId, entry.foodObjectId].every(
        (id) => id !== undefined && entities.has(id),
      );
    const free = policy !== undefined && plotHolder(policy, state, entry.id) === undefined;
    return visible ? [{ id: entry.id, name: entry.name, placeId, free }] : [];
  });
}

/**
 * The growers' plots a visitor may read from their lane: like the open plots, only one whose crop
 * grows in a space of the visitor policy and whose crop and grower it lists and this visitor can tell
 * apart, each by its public handle. One they have not found, or know only as one of a group, is left out.
 */
export function visibleGrowersPlots(
  policy: WorldBehaviorPolicy | undefined,
  state: WorldState,
  { policy: map }: InstalledVisitorPolicy,
  observer: VisitorObserver,
) {
  const spaces = new Set(map.spaces.map((space) => space.id));
  const known = (id: string) =>
    visitorItemsOf(map, [id]).flatMap((item) => knownVisitorItem(map, observer, item) ?? [])[0]?.id;
  return (policy?.plots?.entries ?? []).flatMap((entry) => {
    if (policy === undefined || entry.ownerActorId === undefined) return [];
    const holder = plotHolder(policy, state, entry.id);
    if (holder === undefined || !("actorId" in holder)) return [];
    const growerId = known(holder.actorId);
    const cropId = known(entry.plantId);
    const placeId = state.entities.find((value) => value.objectId === entry.plantId)?.spaceId;
    return growerId !== undefined &&
      cropId !== undefined &&
      placeId !== undefined &&
      spaces.has(placeId)
      ? [{ id: entry.id, name: entry.name, placeId, growerId, cropId }]
      : [];
  });
}

function named({ name, article }: { readonly name: string; readonly article?: string }): string {
  return article === undefined ? name : `${article} ${name}`;
}

/**
 * The declared wells and barrels the visitor sees where they stand in `placeId`, each by the public
 * handle `plot-fill` takes. One their look hides, or shows only as one of a group, is left out.
 */
export function visiblePlotSources(
  policy: WorldBehaviorPolicy | undefined,
  state: WorldState,
  placeId: string | undefined,
  { policy: map, anchor, possessions, observer }: VisitorSight,
) {
  const view =
    anchor === placeId
      ? lookAsVisitor(map, anchor ?? null, state, possessions, observer)
      : undefined;
  if (view?.ok !== true) return [];
  const shown = new Set(view.entities.map((entity) => entity.id));
  return (policy?.plots?.water?.sources ?? []).flatMap((id) =>
    visitorItemsOf(map, [id]).flatMap((item) => {
      const known = knownVisitorItem(map, observer, item);
      const source = state.entities.find((entity) => entity.objectId === id);
      return known !== undefined && shown.has(known.id)
        ? [{ id: known.id, name: named(known), water: source?.resource?.quantity ?? 0 }]
        : [];
    }),
  );
}

interface PlotWindow {
  part: string;
  head: string;
  ids: string[];
  start: string | undefined;
}

function plotEvents(events: unknown[]) {
  // Journal order; a kernel event is decoded once.
  const decoded = (events as { event_type: string; payload: unknown }[]).map((row) =>
    row.event_type === "visitor.commons"
      ? { fact: row.payload as FactPayload }
      : {
          kernel: plainValue(
            decodeCanonicalNode((row.payload as { kernelEvent: unknown }).kernelEvent),
          ) as AwayReportEvent,
        },
  );
  // The visitor offers the window's settlements close, wherever in the journal they were made.
  const settled = decoded.flatMap((row) => {
    const id =
      "fact" in row
        ? row.fact.fact?.action === "trade-accept"
          ? row.fact.fact.tradeId
          : undefined
        : (row.kernel.type === "trade.settled" || row.kernel.type === "trade.declined") &&
            typeof (row.kernel.payload as Record<string, unknown>).offererPersonaId === "string"
          ? (row.kernel.payload as Record<string, unknown>).tradeId
          : undefined;
    return typeof id === "string" ? [id] : [];
  });

  return { decoded, settled };
}

async function plotHistory(client: PostgreSqlClient, read: VisitorPlotRead, windows: PlotWindow[]) {
  const { tenantId, worldId, timelineId } = read.scope;
  const scoped = `tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=stay.part AND partition_sequence<=stay.head`;
  return withClientTransaction(
    client,
    { authorization: read.authorization, begin: "BEGIN READ ONLY" },
    async () => {
      // Limit each plot independently. The reader needs the start even for an empty window.
      const { rows } = await client.query(
        `SELECT stay.part, boundary.since, ARRAY(SELECT to_jsonb(event) FROM (
        SELECT event_type, payload FROM clockgrove.events
        WHERE ${scoped} AND simulation_time>boundary.since::bigint
          AND (event_type='visitor.commons' OR payload ? 'kernelEvent' AND (
            event_type LIKE 'trade.%' OR
            event_type NOT IN ('routine.selected','growth.integrated') AND EXISTS (
              SELECT 1 FROM unnest(stay.ids) AS id
                WHERE position(to_json(id)::text IN payload::text)>0)))
        ORDER BY partition_sequence DESC LIMIT ${PLOT_REPORT_MAX_EVENTS}
      ) event) AS events
      FROM jsonb_to_recordset($4) stay(part text, head bigint, ids text[], start text)
      CROSS JOIN LATERAL (SELECT coalesce(stay.start,(
        SELECT payload->>'simulationTime' FROM clockgrove.events
          WHERE ${scoped} AND event_type='visitor.commons'
            AND payload->'fact'->>'action'='plot-claim' AND payload->'fact'->>'plotId'=stay.ids[1]
          ORDER BY partition_sequence DESC LIMIT 1),'0') AS since OFFSET 0) boundary`,
        [tenantId, worldId, timelineId, JSON.stringify(windows)],
      );
      const results = new Map(
        (rows as { part: string; since: string; events: unknown[] }[]).map(
          ({ part, since, events }) => {
            const { decoded, settled } = plotEvents(events.reverse());
            return [
              part,
              { from: since, rows: decoded, settled, offers: new Map<string, Offer>() },
            ];
          },
        ),
      );
      const trades = windows.flatMap(({ part, head }) => {
        const ids = results.get(part)!.settled;
        return ids.length ? [{ part, head, ids }] : [];
      });
      if (trades.length) {
        // A settlement may close an offer made before the report window.
        const offers = await client.query(
          `SELECT stay.part,payload->'fact'->'offer' AS offer,payload->'kernelEvent' AS event
         FROM jsonb_to_recordset($4) stay(part text,head bigint,ids text[])
         JOIN clockgrove.events ON ${scoped}
         WHERE event_type='visitor.commons' AND payload->'fact'->>'action'='trade-offer'
            AND payload->'fact'->'offer'->>'tradeId'=ANY(stay.ids)
           OR event_type='trade.offered' AND EXISTS (SELECT 1 FROM unnest(stay.ids) AS id
              WHERE position(to_json(id)::text IN payload::text)>0)
         ORDER BY event_type='trade.offered'`,
          [tenantId, worldId, timelineId, JSON.stringify(trades)],
        );
        for (const row of offers.rows as { part: string; offer: Offer | null; event: unknown }[]) {
          const offer = (row.offer ??
            (plainValue(decodeCanonicalNode(row.event)) as AwayReportEvent).payload) as Offer & {
            tradeId?: unknown;
          };
          results.get(row.part)!.offers.set(String(offer.tradeId), offer);
        }
      }
      return results;
    },
  );
}

/** All held plots for one visitor in one world, in stay order. */
export async function awayPlots(
  client: PostgreSqlClient,
  places: VisitorPlotRead[],
  since: string,
) {
  const first = places[0];
  if (!first) return [];
  const policy = behaviorPolicy(first.resources);
  const windows = places.flatMap(({ scope, state, personaId, head }) => {
    const cursor = state.plots?.find((entry) => entry.holderPersonaId === personaId);
    const plot = policy?.plots?.entries.find((entry) => entry.id === cursor?.plotId);
    return plot
      ? [
          {
            part: scope.partitionId,
            head: String(head),
            start: since,
            ids: [plot.id, plot.plantId, plot.waterObjectId, plot.foodObjectId].filter(
              (id) => id !== undefined,
            ),
          },
        ]
      : [];
  });
  if (!windows.length) return [];
  const history = await plotHistory(client, first, windows);
  const lines: string[] = [];
  for (const place of places) {
    if (!history.has(place.scope.partitionId)) continue;
    const told = await projectVisitorPlot(client, place, { since }, history);
    if (told.ok && "report" in told && told.report) lines.push(...told.report.lines);
  }
  return lines;
}

/**
 * A visitor's open plot, as its holder or a helper reads it: the plot, its crop, can and basket at
 * the partition head, and what happened to them in `(since, now]`. `since` defaults to the time of
 * the plot's claim. A persona holding no plot and naming none gets the open plots it may claim; one
 * naming a plot it neither holds nor helps on gets a refusal. `offers` lists the open trade offers the
 * persona made or was made. Naming a grower's plot where the reader stands returns its crop and what
 * its grower and others did to it, by default since the day began.
 */
export function readVisitorPlot(
  client: PostgreSqlClient,
  read: VisitorPlotRead,
  query: VisitorPlotQuery,
) {
  return projectVisitorPlot(client, read, query);
}

async function projectVisitorPlot(
  client: PostgreSqlClient,
  read: VisitorPlotRead,
  query: VisitorPlotQuery,
  prepared?: Awaited<ReturnType<typeof plotHistory>>,
) {
  const { plotId, since } = query;
  if (plotId !== undefined && (typeof plotId !== "string" || plotId.length > 512))
    throw new ContractDecodeError("plotId", "expected a plot id");
  if (since !== undefined && (typeof since !== "string" || !DECIMAL.test(since)))
    throw new ContractDecodeError("since", "expected a simulation time in decimal milliseconds");
  const { state, personaId } = read;
  const policy = behaviorPolicy(read.resources);
  const cursor = state.plots?.find((entry) =>
    plotId === undefined
      ? entry.holderPersonaId === personaId
      : entry.plotId === plotId &&
        (entry.holderPersonaId === personaId ||
          entry.helpers?.some((helper) => helper.personaId === personaId) === true),
  );
  const entities = new Map(read.installed.policy.entities.map((entry) => [entry.id, entry]));
  // A name only for a thing the visitor policy lists and this visitor can tell apart; never an id.
  // Each caller says something neutral for anything else.
  const knownItem = (id: string) => {
    const entity = entities.get(id);
    return entity && knownVisitorItem(read.installed.policy, read.sight.observer, entity);
  };
  const publicName = (id: string): string | undefined => {
    const known = knownItem(id);
    return known && named(known);
  };
  const person = (id: string) => ({ id, name: read.personaName(id) });
  // A grower goes by the handle and name this visitor knows it by. One they cannot tell apart is
  // "Someone", with its id only when the policy leaves it out and the reader named it themselves.
  const grower = (id: string, byReader: boolean) => {
    const known = knownItem(id);
    if (known !== undefined) return { id: known.id, name: named(known) };
    return byReader && !entities.has(id) ? { id, name: "Someone" } : { name: "Someone" };
  };
  // An amount by its kind; a whole thing by the handle and name this visitor knows it by.
  const side = (goods: TradeSide) => {
    if (isTradeAmount(goods)) return { kind: goods.kind, quantity: goods.quantity };
    const known = knownItem(goods.objectId);
    return known === undefined ? { name: "Something" } : { id: known.id, name: named(known) };
  };
  // The open offers the caller made or was made.
  const offers = (state.trades ?? []).flatMap((offer) => {
    const byReader = isVisitorTradeOffer(offer) && offer.personaId === personaId;
    if (!byReader && !("toPersonaId" in offer && offer.toPersonaId === personaId)) return [];
    const from = isVisitorTradeOffer(offer)
      ? person(offer.personaId)
      : grower(offer.actorId, false);
    const to =
      "toPersonaId" in offer ? person(offer.toPersonaId) : grower(offer.toActorId, byReader);
    return [
      {
        id: offer.tradeId,
        from,
        to,
        give: side(offer.give),
        want: side(offer.want),
      },
    ];
  });
  const growers = visibleGrowersPlots(policy, state, read.installed, read.sight.observer);
  const tended = cursor === undefined ? growers.find((entry) => entry.id === plotId) : undefined;
  if (tended !== undefined && tended.placeId !== read.sight.anchor) {
    const refusal: Refusal = {
      ok: false,
      error: "not-here",
      reason: `You must be where ${tended.name} grows to see it.`,
    };
    return refusal;
  }
  const plot = policy?.plots?.entries.find((entry) => entry.id === (tended?.id ?? cursor?.plotId));
  const holder = cursor?.holderPersonaId;
  if (plot === undefined || (tended === undefined && holder === undefined)) {
    if (plotId !== undefined) {
      const refusal: Refusal = {
        ok: false,
        error: "not-yours",
        reason: "You neither hold that plot nor help on it.",
      };
      return refusal;
    }
    // A visitor with no plot learns which open plots there are, which are free to claim, the growers'
    // plots, and the offers of what is in their hands or another's.
    return {
      ok: true as const,
      plot: null,
      open: discoverableOpenPlots(policy, state, read.installed),
      growers: growers.map(({ cropId: _crop, ...grower }) => grower),
      offers,
    };
  }
  const objects = [plot.plantId, plot.waterObjectId, plot.foodObjectId].filter(
    (id) => id !== undefined,
  );
  const quantity = (id: string) =>
    state.entities.find((entity) => entity.objectId === id)?.resource?.quantity ?? 0;
  const growth = state.ecology?.plants.find((entry) => entry.objectId === plot.plantId);
  const stages = policy?.ecology?.plants.find((entry) => entry.objectId === plot.plantId)?.stages;
  // The wells and barrels the visitor sees beside the plot, to fill the can from.
  const placeId = state.entities.find((entity) => entity.objectId === plot.plantId)?.spaceId;
  const sources = visiblePlotSources(policy, state, placeId, read.sight);

  const { partitionId } = read.scope;
  const start =
    since ??
    (tended === undefined || policy?.environment === undefined
      ? undefined
      : String(state.simulationTime - timeOfDayAt(policy, state.simulationTime)));
  const history =
    prepared ??
    (await plotHistory(client, read, [
      { part: partitionId, head: String(read.head), ids: [plot.id, ...objects], start },
    ]));
  const { from, rows, offers: offerFacts } = history.get(partitionId)!;
  const personas = new Set<string>();
  const events: AwayReportEvent[] = [];
  // The holders the reader gave from or received into: its own, whatever the policy shows.
  const own = new Set<unknown>();
  for (const offer of offerFacts.values())
    if (offer.personaId === personaId) own.add(offer.give?.objectId).add(offer.receiveObjectId);
  for (const row of rows) {
    if ("fact" in row) {
      const fact = row.fact.fact;
      if (fact?.personaId === personaId) {
        if (fact.action === "plot-harvest") own.add(fact.toObjectId);
        if (fact.action === "trade-accept") {
          own.add(fact.receiveObjectId);
          if (typeof fact.tradeId === "string")
            own.add(offerFacts.get(fact.tradeId)?.want?.objectId);
        }
      }
      for (const event of factEvents(row.fact, offerFacts)) {
        for (const key of PARTY_FIELDS) {
          const id = (event.payload as Record<string, unknown>)[key];
          if (typeof id === "string") personas.add(id);
        }
        events.push(event);
      }
      continue;
    }
    const { kernel } = row;
    const payload = kernel.payload as Record<string, unknown> | null;
    const offerer = payload?.offererPersonaId;
    if (typeof offerer === "string") personas.add(offerer);
    if (typeof payload?.toPersonaId === "string") personas.add(payload.toPersonaId);
    if (kernel.type === "trade.lapsed")
      for (const party of [payload?.from, payload?.to] as Holder[])
        if (party.kind === "persona") personas.add(party.personaId);
    // A grower's answer to a visitor's offer also names the holder the visitor received into.
    const offer =
      (kernel.type === "trade.settled" || kernel.type === "trade.declined") &&
      typeof offerer === "string"
        ? offerFacts.get(String(payload?.tradeId))
        : undefined;
    events.push(
      ...withPoured({
        type: kernel.type,
        payload:
          offer === undefined
            ? kernel.payload
            : { ...payload, offererReceiveObjectId: offer.receiveObjectId },
        simulationTime: BigInt(kernel.simulationTime),
      }),
    );
  }
  // Every party and holder a line may name, named as visitors may know it: a visitor by its public
  // name, a thing or grower the author shows visitors by its public name, the plot's own things by
  // what they are to its holder, the reader's other holders as its own, anything else neutrally.
  const crop = publicName(plot.plantId) ?? "your plot";
  const holders: [string | undefined, string][] = [
    [plot.waterObjectId, "the plot's water"],
    [plot.foodObjectId, "the plot's food"],
  ];
  const names = new Map<string, string>([
    [plot.id, crop],
    [plot.plantId, crop],
    ...holders.flatMap(([id, unseen]): [string, string][] =>
      id === undefined ? [] : [[id, publicName(id) ?? unseen]],
    ),
    // The offerer of a trade a visitor accepted may be a grower.
    ...[...personas].map((id): [string, string] => [id, publicName(id) ?? read.personaName(id)]),
  ]);
  // The parties to an offer that lapsed, and a whole thing named by one, are named inside its payload.
  for (const { type, payload } of events) {
    if (type !== "trade.lapsed" && type !== "trade.offered") continue;
    const { from, to, give, want } = payload as Partial<TradeLapsedPayload>;
    const inner = [
      ...[from, to].flatMap((one) =>
        one?.kind === "character" ? [[one.objectId, "Someone"]] : [],
      ),
      ...[give, want].flatMap((one) =>
        one === undefined || isTradeAmount(one) ? [] : [[one.objectId, "something"]],
      ),
    ] as const;
    for (const [id, unseen] of inner)
      if (id !== undefined && !names.has(id)) names.set(id, publicName(id) ?? unseen!);
  }
  for (const event of events)
    for (const [fields, unseen] of [
      [PARTY_FIELDS, () => "Someone"],
      [
        HOLDER_FIELDS,
        (id: string) => (own.has(id) ? "one of your stores" : "a store out of sight"),
      ],
    ] as const)
      for (const key of fields) {
        const id = (event.payload as Record<string, unknown> | null)?.[key];
        if (typeof id === "string" && !names.has(id)) names.set(id, publicName(id) ?? unseen(id));
      }
  // Only its holder and helpers hear when a claim is due to lapse, not whoever passes a grower's plot.
  const claim = holder === undefined ? undefined : claimOn(state, "plot", plot.id);
  const report = plotAwayReport({
    events,
    objectIds: [plot.id, ...objects],
    since: BigInt(from),
    until: state.simulationTime,
    reader: personaId,
    names: Object.fromEntries(names),
    claim,
  });
  const growing = {
    id: plot.plantId,
    stage: growth === undefined ? null : (stages?.[growth.stage]?.name ?? null),
    food: quantity(plot.plantId),
    wetness: growth?.wetness ?? 0,
  };
  const told = { since: from, lines: report.lines.slice(-PLOT_REPORT_MAX_LINES) };
  if (cursor === undefined || holder === undefined)
    return {
      ok: true as const,
      plot: {
        id: plot.id,
        name: plot.name,
        grower: grower(plot.ownerActorId!, false),
        crop: { ...growing, id: tended!.cropId },
      },
      report: told,
    };
  return {
    ok: true as const,
    plot: {
      id: plot.id,
      name: plot.name,
      holder: person(holder),
      helpers: [
        ...(cursor.helpers ?? []).map(({ personaId: id, uses }) => ({ ...person(id), uses })),
        ...cursor.grants.map(({ actorId: id, uses }) => ({
          ...grower(id, holder === personaId),
          uses,
        })),
      ],
      crop: growing,
      water: quantity(plot.waterObjectId!),
      food: quantity(plot.foodObjectId!),
      seeds: cursor.seeds ?? 0,
      fallow: cursor.fallow === true,
      // When the claim ends unless one of these acts tends it first.
      ...(claim && {
        claim: {
          lapsesAt: claim.deadline.toString(),
          tending: policy?.plots?.claims?.lapse?.tending ?? [],
        },
      }),
    },
    sources,
    report: told,
    offers,
  };
}
