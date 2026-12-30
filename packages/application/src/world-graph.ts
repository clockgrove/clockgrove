import {
  GRAPH_FUNCTIONAL_EDGE_TYPES,
  GRAPH_PROJECTION,
  type GraphEdgeType,
  type GraphEndpoint,
  type GraphNodeKind,
  type GraphTraversalDirection,
  type GraphTraversalRefusal,
  type PartitionId,
  type TenantId,
  type TimelineId,
  type WorldId,
} from "@clockgrove/contracts";
import { compareUtf16, type PlaceEventData, type WorldState } from "@clockgrove/domain";
import { canonicalBytes, sha256Hex, type WorldVersion } from "@clockgrove/kernel";

import { decodeCanonicalNode } from "./canonical-node.js";
import { WORLD_GENESIS_CREATED } from "./event-registry.js";
import type { JournalRangeReader, StoredEvent } from "./journal-reader.js";
import { plainValue } from "./partition-state.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import { type DecodeResource, reconstructBirthState } from "./world-birth.js";
import { answersAnotherPlace, PLACE_MESSAGE_EVENTS } from "./world-command/place-message.js";
import type { WorldProvisioningStore } from "./world-provisioning-ports.js";

// The world graph's projection (issue 543, `docs/protocols/world-graph.md`): public world events,
// through the closed table of `@clockgrove/contracts` (`GRAPH_PROJECTION`), become node and edge
// operations that `clockgrove.project_world_graph` applies in order. The projection is pure, so the
// command's transaction, a redelivery and a rebuild from the journal write the same rows.

export interface WorldGraphNode {
  readonly nodeId: string;
  readonly kind: GraphNodeKind;
  /** The event that first names the node. */
  readonly eventId: string;
}

export type WorldGraphOp =
  | {
      readonly op: "open";
      /** `<source event ID>#<ordinal of the edge within that event>`. */
      readonly edgeId: string;
      readonly type: GraphEdgeType;
      readonly from: string;
      readonly to: string;
      readonly eventId: string;
      /** Simulation time, decimal. */
      readonly validFrom: string;
      /** The type is functional: the subject's earlier open edge of the type closes. */
      readonly closes: boolean;
    }
  | {
      readonly op: "end";
      readonly type: GraphEdgeType;
      readonly from: string;
      readonly eventId: string;
      readonly at: string;
    };

/** One transaction's projection, in event order. */
export interface WorldGraphBatch {
  readonly nodes: readonly WorldGraphNode[];
  readonly ops: readonly WorldGraphOp[];
}

/** A committed public world event as the projection reads it. */
export interface WorldGraphEvent {
  readonly eventId: string;
  /** The journal event type: a kernel event's own type. */
  readonly type: string;
  readonly simulationTime: bigint;
  /** The kernel event's payload. */
  readonly payload: unknown;
}

export interface WorldGraphScope {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
}

/** A bounded walk of one world timeline's graph from `startNodeId` (`traverse_world_graph`, 0100). */
export interface WorldGraphTraversalRequest {
  readonly startNodeId: string;
  readonly edgeTypes: readonly GraphEdgeType[];
  readonly direction: GraphTraversalDirection;
  readonly maxDepth: number;
  readonly maxNodes: number;
  /** Simulation time the edges must be valid at; absent, only open edges (the facts now). */
  readonly asOf?: bigint;
}

/** A traversal over one of its bounds: a typed refusal, never a partial answer. */
export class GraphTraversalRefusedError extends Error {
  constructor(readonly code: GraphTraversalRefusal) {
    super(`graph traversal refused: ${code}`);
    this.name = "GraphTraversalRefusedError";
  }
}

/** The traversal's start node is absent, or above the caller's ceiling: indistinguishable. */
export class GraphNodeNotFoundError extends Error {
  constructor(readonly nodeId: string) {
    super("graph node not found");
    this.name = "GraphNodeNotFoundError";
  }
}

/** Writes a batch as the world's system principal; returns the rows it added or changed. */
export interface WorldGraphStore {
  project(scope: WorldGraphScope, batch: WorldGraphBatch): Promise<number>;
}

const FUNCTIONAL: ReadonlySet<string> = new Set(GRAPH_FUNCTIONAL_EDGE_TYPES);

type Rec = Readonly<Record<string, unknown>>;
type Resolved = { readonly id: string; readonly kind: GraphNodeKind };

/** The stable attributes the projection reads of a world entity. */
export interface WorldGraphEntity {
  readonly kind: GraphNodeKind;
  readonly spaceId?: string;
  readonly householdId?: string;
}

/**
 * The world's entities by object ID, as the projection reads them. The caller seeds it from the
 * state before the events (`worldGraphEntities`); the projection adds each entity an event creates
 * (`object.created`, a birth's child), so a later event of the same batch, or of a later page of a
 * rebuild, reads it too.
 */
export type WorldGraphEntities = Pick<Map<string, WorldGraphEntity>, "get" | "set">;

const isRecord = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An entity is an actor when it has needs; anything else placed in the world is an object. */
function entityKind(entity: Rec): GraphNodeKind {
  return entity.actor === undefined ? "object" : "actor";
}

function remember(entities: WorldGraphEntities, entity: Rec): void {
  if (typeof entity.objectId !== "string") return;
  entities.set(entity.objectId, {
    kind: entityKind(entity),
    ...(typeof entity.spaceId === "string" ? { spaceId: entity.spaceId } : {}),
  });
}

/** The entities of a world state, for `projectWorldEvents`. */
export function worldGraphEntities(state: WorldState): WorldGraphEntities {
  const entities: WorldGraphEntities = new Map();
  for (const entity of plainValue(state.entities) as unknown[])
    if (isRecord(entity)) remember(entities, entity);
  for (const entry of state.lifecycle?.entries ?? []) {
    const entity = entities.get(entry.objectId);
    if (entity !== undefined)
      entities.set(entry.objectId, { ...entity, householdId: entry.householdId });
  }
  return entities;
}

/** The entities of a version of the world, each read alone when the projection asks for it. */
export function worldGraphEntitiesOf(version: Pick<WorldVersion, "item">): WorldGraphEntities {
  const entities: WorldGraphEntities & Pick<Map<string, unknown>, "has"> = new Map();
  return {
    set: (id, entity) => entities.set(id, entity),
    get(id) {
      if (!entities.has(id)) {
        const entity = version.item("thing", id);
        if (isRecord(entity)) remember(entities, entity);
        const known = entities.get(id);
        const life = version.item("lifecycle", id);
        if (known !== undefined && isRecord(life) && typeof life.householdId === "string")
          entities.set(id, { ...known, householdId: life.householdId });
      }
      return entities.get(id);
    },
  };
}

/** Where an entity is: its location object, else its space. */
function placement(entity: Rec, entities: WorldGraphEntities): Resolved | undefined {
  if (typeof entity.locationId === "string")
    return { id: entity.locationId, kind: entities.get(entity.locationId)?.kind ?? "object" };
  if (typeof entity.spaceId === "string") return { id: entity.spaceId, kind: "space" };
  return undefined;
}

/** A world object's node: its kind from the world's state (an object when the state lacks it). */
function object(id: string, entities: WorldGraphEntities): Resolved {
  return { id, kind: entities.get(id)?.kind ?? "object" };
}

function spaceOf(id: unknown, entities: WorldGraphEntities): Resolved | undefined {
  const spaceId = typeof id === "string" ? entities.get(id)?.spaceId : undefined;
  return spaceId === undefined ? undefined : { id: spaceId, kind: "space" };
}

/** A household names a logical graph node independent of the world's object and space IDs. */
function householdNode(householdId: string): Resolved {
  return { id: `household:${sha256Hex(canonicalBytes(householdId))}`, kind: "household" };
}

function endpoint(
  end: GraphEndpoint,
  payload: Rec,
  entity: Rec | undefined,
  entities: WorldGraphEntities,
  subject: Resolved | undefined,
): Resolved | undefined {
  if ("entity" in end) {
    if (entity === undefined) return undefined;
    if (end.entity === "placement") return placement(entity, entities);
    return typeof entity.objectId === "string" ? object(entity.objectId, entities) : undefined;
  }
  if ("spaceOf" in end) return spaceOf(payload[end.spaceOf], entities);
  if ("householdOf" in end) {
    const member = payload[end.householdOf];
    const householdId = typeof member === "string" ? entities.get(member)?.householdId : undefined;
    return householdId === undefined ? undefined : householdNode(householdId);
  }
  const value = payload[end.field];
  if (typeof value === "string") return object(value, entities);
  if (value === null && "orSubjectSpace" in end) return spaceOf(subject?.id, entities);
  return undefined;
}

class BatchBuilder {
  private readonly nodes = new Map<string, WorldGraphNode>();
  private readonly ops: WorldGraphOp[] = [];

  node(resolved: Resolved, eventId: string): void {
    if (!this.nodes.has(resolved.id))
      this.nodes.set(resolved.id, { nodeId: resolved.id, kind: resolved.kind, eventId });
  }

  open(
    type: GraphEdgeType,
    from: Resolved,
    to: Resolved,
    eventId: string,
    ordinal: number,
    at: bigint,
  ): void {
    this.node(from, eventId);
    this.node(to, eventId);
    this.ops.push({
      op: "open",
      edgeId: `${eventId}#${ordinal}`,
      type,
      from: from.id,
      to: to.id,
      eventId,
      validFrom: at.toString(),
      closes: FUNCTIONAL.has(type),
    });
  }

  end(type: GraphEdgeType, from: Resolved, eventId: string, at: bigint): void {
    this.ops.push({ op: "end", type, from: from.id, eventId, at: at.toString() });
  }

  build(): WorldGraphBatch {
    return { nodes: [...this.nodes.values()], ops: this.ops };
  }
}

/** Adds the entities an event creates, before its edges are read. */
function learn(event: WorldGraphEvent, payload: Rec, entities: WorldGraphEntities): void {
  if (event.type === "object.created" && isRecord(payload.object))
    remember(entities, payload.object);
  if (event.type === "lifecycle.born" && typeof payload.childId === "string") {
    // The kernel puts a newborn, which has needs, in its gestating parent's space.
    const parent =
      typeof payload.gestatingParentId === "string"
        ? entities.get(payload.gestatingParentId)
        : undefined;
    entities.set(payload.childId, {
      kind: "actor",
      ...(parent?.spaceId === undefined ? {} : { spaceId: parent.spaceId }),
      ...(parent?.householdId === undefined ? {} : { householdId: parent.householdId }),
    });
    // A parent who died since is in no place any more, and was an actor all the same.
    const { coParentId } = payload;
    if (typeof coParentId === "string" && entities.get(coParentId) === undefined)
      entities.set(coParentId, { kind: "actor" });
  }
}

type PlaceArrival = Pick<Extract<PlaceEventData, { type: "place.arrived" }>["payload"], "cargo"> & {
  readonly spaceId?: string;
};

/** The ops of one event, through every table entry of its type in table order. */
function projectEvent(
  builder: BatchBuilder,
  event: WorldGraphEvent,
  entities: WorldGraphEntities,
): void {
  if (!isRecord(event.payload)) return;
  const payload = event.payload;
  learn(event, payload, entities);
  const entity = isRecord(payload.object) ? payload.object : undefined;
  let ordinal = 0;
  // Until they arrive, whoever is on the way is known to those who could see them where they left.
  if (event.type === "place.arrived" || event.type === "place.returned") {
    const { cargo, spaceId } = payload as PlaceArrival;
    for (const thing of cargo.entities) {
      const to = { id: spaceId ?? thing.spaceId, kind: "space" } as const;
      remember(entities, { ...thing, spaceId: to.id });
      const from = object(thing.objectId, entities);
      builder.open("located-in", from, to, event.eventId, ordinal, event.simulationTime);
      ordinal += 1;
    }
    return;
  }
  for (const entry of GRAPH_PROJECTION) {
    if (entry.eventType !== event.type) continue;
    const from = endpoint(entry.from, payload, entity, entities, undefined);
    if (from === undefined) continue;
    if (entry.effect === "end") {
      builder.end(entry.edgeType, from, event.eventId, event.simulationTime);
      continue;
    }
    const to =
      entry.to === undefined ? undefined : endpoint(entry.to, payload, entity, entities, from);
    if (to === undefined) continue;
    builder.open(entry.edgeType, from, to, event.eventId, ordinal, event.simulationTime);
    ordinal += 1;
  }
}

/** Whether events of `type` project anything; those that do not need no entities read for them. */
export function projectsToGraph(type: string): boolean {
  if (type === "place.arrived" || type === "place.returned") return true;
  return GRAPH_PROJECTION.some((entry) => entry.eventType === type);
}

/**
 * The projection of committed kernel events, in commit order. `entities` holds the world's entities
 * before the first event (`worldGraphEntities`) and gains those the events create.
 */
export function projectWorldEvents(
  events: readonly WorldGraphEvent[],
  entities: WorldGraphEntities,
): WorldGraphBatch {
  const builder = new BatchBuilder();
  for (const event of events) projectEvent(builder, event, entities);
  return builder.build();
}

/**
 * The world's birth facts: placement in object ID order, then seed parentage and household
 * membership. All cite `WorldGenesisCreated` at the simulation epoch.
 */
export function projectGenesis(
  state: WorldState,
  genesis: { readonly eventId: string; readonly simulationTime: bigint },
): WorldGraphBatch {
  const entries = GRAPH_PROJECTION.filter((entry) => entry.eventType === WORLD_GENESIS_CREATED);
  const known = worldGraphEntities(state);
  const entities = (plainValue(state.entities) as Rec[])
    .filter(isRecord)
    .sort((left, right) => compareUtf16(String(left.objectId), String(right.objectId)));
  const builder = new BatchBuilder();
  for (const entity of entities)
    if (typeof entity.objectId === "string")
      builder.node({ id: entity.objectId, kind: entityKind(entity) }, genesis.eventId);
  const spaces = [
    ...new Set(
      entities.flatMap((entity) => (typeof entity.spaceId === "string" ? [entity.spaceId] : [])),
    ),
  ].sort(compareUtf16);
  for (const space of spaces) builder.node({ id: space, kind: "space" }, genesis.eventId);
  let ordinal = 0;
  for (const entity of entities)
    for (const entry of entries) {
      const from = endpoint(entry.from, {}, entity, known, undefined);
      const to = entry.to === undefined ? undefined : endpoint(entry.to, {}, entity, known, from);
      if (from === undefined || to === undefined || entry.effect !== "open") continue;
      builder.open(entry.edgeType, from, to, genesis.eventId, ordinal, genesis.simulationTime);
      ordinal += 1;
    }
  const life = (state.lifecycle?.entries ?? []).toSorted((a, b) =>
    compareUtf16(a.objectId, b.objectId),
  );
  for (const entry of life) {
    const member = object(entry.objectId, known);
    for (const parentId of entry.parentIds) {
      const parent = { id: parentId, kind: "actor" } as const;
      builder.open("parent-of", parent, member, genesis.eventId, ordinal, genesis.simulationTime);
      ordinal += 1;
    }
    builder.open(
      "member-of",
      member,
      householdNode(entry.householdId),
      genesis.eventId,
      ordinal,
      genesis.simulationTime,
    );
    ordinal += 1;
  }
  return builder.build();
}

/** An empty batch writes nothing and costs no statement. */
export function isEmptyGraphBatch(batch: WorldGraphBatch): boolean {
  return batch.nodes.length === 0 && batch.ops.length === 0;
}

/** Journal events read per page by the rebuild, as `partition-replay.ts` pages its replay. */
const REBUILD_PAGE = 2_000n;

export interface WorldGraphRebuildPorts {
  readonly events: JournalRangeReader;
  readonly birth: Pick<WorldProvisioningStore, "readBirth">;
  readonly decodeResource: DecodeResource;
  readonly store: WorldGraphStore;
}

/** Per partition, the next sequence a rebuild reads; a partition not named starts at 1. */
export type WorldGraphRebuildCursor = Readonly<Record<string, string>>;

export interface WorldGraphRebuildResult {
  /** Projected events this run wrote (the birth placement counts as one). */
  readonly events: number;
  /** Rows added or changed. */
  readonly changed: number;
  /** Where the next run starts: the checkpoint to store after this run commits. */
  readonly cursor: WorldGraphRebuildCursor;
  /** Every partition was read to its head. */
  readonly done: boolean;
}

/**
 * Rebuilds a world's graph from its journal: the birth placement at its `WorldGenesisCreated` event
 * first, then every partition's public kernel events, each partition's in sequence order and an answer to
 * another place after what it answers, so whoever crossed is where they came to last. They are written
 * a page at a time, through the same projection and store as the command path. The returned `cursor` is
 * a checkpoint: a run given it resumes after the last event written. `maxPages` bounds the pages one run
 * reads past its checkpoint, whether or not an undo emptied them; a world of many places reads as
 * many as it has places with more, if that is above `maxPages`. Rows already there are kept and an edge already there
 * still closes the subject's earlier open edge, so a rerun adds nothing and a rebuild over rows the
 * command path wrote first (a world older than the graph) ends with the rows a rebuild into empty
 * tables writes. `authorization` is the world's system principal, with a ceiling covering every class
 * the partitions hold (a hidden row is a sequence gap).
 */
export async function rebuildWorldGraph(
  authorization: RuntimeAuthorizationContext,
  scope: {
    readonly tenantId: TenantId;
    readonly worldId: WorldId;
    readonly timelineId: TimelineId;
    readonly partitions: readonly { readonly partitionId: PartitionId }[];
  },
  ports: WorldGraphRebuildPorts,
  options: { readonly cursor?: WorldGraphRebuildCursor; readonly maxPages?: number } = {},
): Promise<WorldGraphRebuildResult> {
  const graphScope = {
    tenantId: scope.tenantId,
    worldId: scope.worldId,
    timelineId: scope.timelineId,
  };
  const partitions = [...scope.partitions].sort((left, right) =>
    compareUtf16(left.partitionId, right.partitionId),
  );
  const cursor: Record<string, string> = { ...options.cursor };
  const next = (partitionId: string) => BigInt(cursor[partitionId] ?? "1");
  let pages = options.maxPages ?? Number.POSITIVE_INFINITY;
  let events = 0;
  let changed = 0;
  const partitionScope = (partitionId: PartitionId) => ({
    tenantId: scope.tenantId,
    timelineId: scope.timelineId,
    partitionId,
  });
  // The world's entities, which the projection reads, from the birth state.
  let entities: WorldGraphEntities = new Map();
  // The birth's placement comes first: its event opens a partition, which may sort after another.
  for (const partition of partitions) {
    const [genesis] = await ports.events.readPartition(partitionScope(partition.partitionId), {
      from: 1n,
      to: 1n,
    });
    if (genesis?.type !== WORLD_GENESIS_CREATED) continue;
    const { birth, seedResources } = await ports.birth.readBirth({
      authorization,
      worldId: scope.worldId,
      timelineId: scope.timelineId,
    });
    const state = reconstructBirthState(birth, seedResources, ports.decodeResource);
    entities = worldGraphEntities(state);
    if (next(partition.partitionId) > 1n) break;
    const batch = projectGenesis(state, {
      eventId: genesis.eventId,
      simulationTime: BigInt(genesis.simulationTime),
    });
    if (!isEmptyGraphBatch(batch)) changed += await ports.store.project(graphScope, batch);
    events += 1;
    break;
  }
  const records = partitions.map(({ partitionId }) => ({
    partitionId,
    /** The first sequence this run writes: a resumed one reads those before for their entities. */
    written: next(partitionId),
    page: [] as readonly StoredEvent[],
    at: 0,
    from: 1n,
    /** Its head as the run starts, which this run reads no further than. */
    last: 0n,
  }));
  for (const record of records)
    record.last = await ports.events.partitionHead(partitionScope(record.partitionId));
  type PlaceRecord = (typeof records)[number];
  // The order is known only once every place's next event is, so there is a page for each with more to
  // write. Whichever needs a second page has been through its first, so a run always moves on.
  if (pages > 0)
    pages = Math.max(pages, records.filter(({ written, last }) => written <= last).length);
  const unread = ({ at, page, from, last }: PlaceRecord) => at === page.length && from <= last;
  /** Reads on to the record's next event, by position: an undo may have left a page short, or empty. */
  const fill = async (record: PlaceRecord): Promise<void> => {
    while (unread(record)) {
      const { from, written } = record;
      // What was written before is read again by pages of its own, which `maxPages` does not count.
      const last = from < written && written <= record.last ? written - 1n : record.last;
      if (from >= written) {
        if (pages <= 0) return;
        pages -= 1;
      }
      const to = from + REBUILD_PAGE - 1n < last ? from + REBUILD_PAGE - 1n : last;
      record.page = await ports.events.readPartition(partitionScope(record.partitionId), {
        from,
        to,
      });
      record.at = 0;
      record.from = to + 1n;
    }
  };
  // What another place may answer, once it is read: an answer waits for it, as `readingOrder` does.
  const heard = new Set<string>();
  const waits = ({ commandId, causationId }: StoredEvent) =>
    records.length > 1 &&
    causationId !== undefined &&
    answersAnotherPlace(commandId) &&
    !heard.has(causationId);
  let batch: WorldGraphEvent[] = [];
  const write = async () => {
    events += batch.length;
    const projected = projectWorldEvents(batch, entities);
    if (!isEmptyGraphBatch(projected)) changed += await ports.store.project(graphScope, projected);
    for (const { partitionId, page, at, from, written } of records) {
      const reached = page[at]?.partitionSequence ?? from;
      if (reached > written) cursor[partitionId] = reached.toString();
    }
    batch = [];
  };
  for (;;) {
    let first: { readonly record: PlaceRecord; readonly event: StoredEvent } | undefined;
    let blocked: typeof first;
    for (const record of records) if (unread(record)) await fill(record);
    // The run has read its pages, and the next event may be in one it has not.
    if (records.some(unread)) break;
    for (const record of records) {
      const event = record.page[record.at];
      if (event === undefined) continue;
      if (waits(event)) blocked ??= { record, event };
      else if (first === undefined || event.simulationTime < first.event.simulationTime)
        first = { record, event };
    }
    // A cause hidden from this reader is not waited for.
    const chosen = first ?? blocked;
    if (chosen === undefined) break;
    const { record, event } = chosen;
    const writes = event.partitionSequence >= record.written;
    record.at += 1;
    if (
      records.length > 1 &&
      (answersAnotherPlace(event.commandId) ||
        (PLACE_MESSAGE_EVENTS as readonly string[]).includes(event.type))
    )
      heard.add(event.eventId);
    const projected = graphEvent(event);
    if (!writes) {
      if (projected) projectWorldEvents([projected], entities);
      continue;
    }
    if (projected) batch.push(projected);
    if (batch.length === Number(REBUILD_PAGE)) await write();
  }
  await write();
  if (records.some(unread)) return { events, changed, cursor, done: false };
  for (const { partitionId, from } of records) cursor[partitionId] ??= from.toString();
  return { events, changed, cursor, done: true };
}

/** A public kernel event as the projection reads it. */
function graphEvent(event: StoredEvent): WorldGraphEvent | undefined {
  if (event.privacyClass !== "public_scene" || event.type === WORLD_GENESIS_CREATED)
    return undefined;
  const kernel = (event.payload as { kernelEvent?: unknown } | null)?.kernelEvent;
  if (kernel === undefined) return undefined;
  const decoded = plainValue(decodeCanonicalNode(kernel as never)) as Rec;
  return {
    eventId: event.eventId,
    type: event.type,
    simulationTime: BigInt(event.simulationTime),
    payload: decoded.payload,
  };
}
