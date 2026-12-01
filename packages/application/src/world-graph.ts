import {
  GRAPH_FUNCTIONAL_EDGE_TYPES,
  GRAPH_PROJECTION,
  type GraphEdgeType,
  type GraphEndpoint,
  type GraphNodeKind,
  type PartitionId,
  type TenantId,
  type TimelineId,
  type WorldId,
} from "@clockgrove/contracts";
import { compareUtf16, type WorldState } from "@clockgrove/domain";

import { decodeCanonicalNode } from "./canonical-node.js";
import { WORLD_GENESIS_CREATED } from "./event-registry.js";
import type { JournalRangeReader } from "./journal-reader.js";
import { plainValue } from "./partition-state.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import { type DecodeResource, reconstructBirthState } from "./world-birth.js";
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
  /** The space of the partition the event is on. */
  readonly spaceId: string;
  readonly simulationTime: bigint;
  /** The kernel event's payload. */
  readonly payload: unknown;
}

export interface WorldGraphScope {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
}

/** Writes a batch as the world's system principal; returns the rows it added or changed. */
export interface WorldGraphStore {
  project(scope: WorldGraphScope, batch: WorldGraphBatch): Promise<number>;
}

const FUNCTIONAL: ReadonlySet<string> = new Set(GRAPH_FUNCTIONAL_EDGE_TYPES);

type Rec = Readonly<Record<string, unknown>>;
type Resolved = { readonly id: string; readonly kind: GraphNodeKind };

const isRecord = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An entity is an actor when it has needs; anything else placed in the world is an object. */
function entityKind(entity: Rec): GraphNodeKind {
  return entity.needs === undefined ? "object" : "actor";
}

/** Where an entity is: its location object, else its space. */
function placement(entity: Rec): Resolved | undefined {
  if (typeof entity.locationId === "string") return { id: entity.locationId, kind: "object" };
  if (typeof entity.spaceId === "string") return { id: entity.spaceId, kind: "space" };
  return undefined;
}

function endpoint(
  end: GraphEndpoint,
  payload: Rec,
  entity: Rec | undefined,
  spaceId: string,
): Resolved | undefined {
  if ("entity" in end) {
    if (entity === undefined) return undefined;
    if (end.entity === "placement") return placement(entity);
    return typeof entity.objectId === "string"
      ? { id: entity.objectId, kind: entityKind(entity) }
      : undefined;
  }
  const value = payload[end.field];
  if (typeof value === "string") return { id: value, kind: end.kind };
  if (value === null && "orSpace" in end) return { id: spaceId, kind: "space" };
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

/** The ops of one event, through every table entry of its type in table order. */
function projectEvent(builder: BatchBuilder, event: WorldGraphEvent): void {
  if (!isRecord(event.payload)) return;
  const payload = event.payload;
  const entity = isRecord(payload.object) ? payload.object : undefined;
  let ordinal = 0;
  for (const entry of GRAPH_PROJECTION) {
    if (entry.eventType !== event.type) continue;
    const from = endpoint(entry.from, payload, entity, event.spaceId);
    if (from === undefined) continue;
    if (entry.effect === "end") {
      builder.end(entry.edgeType, from, event.eventId, event.simulationTime);
      continue;
    }
    const to =
      entry.to === undefined ? undefined : endpoint(entry.to, payload, entity, event.spaceId);
    if (to === undefined) continue;
    builder.open(entry.edgeType, from, to, event.eventId, ordinal, event.simulationTime);
    ordinal += 1;
  }
}

/** The projection of committed kernel events, in commit order. */
export function projectWorldEvents(events: readonly WorldGraphEvent[]): WorldGraphBatch {
  const builder = new BatchBuilder();
  for (const event of events) projectEvent(builder, event);
  return builder.build();
}

/**
 * The world's birth as placement: every entity of the birth state, in object ID order, `located-in`
 * its location or space, from the world's `WorldGenesisCreated` event at the simulation epoch. Every
 * entity and space is a node first, so a location keeps its own kind.
 */
export function projectGenesis(
  state: WorldState,
  genesis: { readonly eventId: string; readonly simulationTime: bigint },
): WorldGraphBatch {
  const entries = GRAPH_PROJECTION.filter((entry) => entry.eventType === WORLD_GENESIS_CREATED);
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
      const from = endpoint(entry.from, {}, entity, "");
      const to = entry.to === undefined ? undefined : endpoint(entry.to, {}, entity, "");
      if (from === undefined || to === undefined || entry.effect !== "open") continue;
      builder.open(entry.edgeType, from, to, genesis.eventId, ordinal, genesis.simulationTime);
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

/**
 * Rebuilds a world's graph from its journal: the birth placement at its `WorldGenesisCreated` event
 * first, then every partition's public kernel events in sequence order, partitions in ID order, a page
 * at a time, through the same projection and store as the command path. Rows already there are kept, so a
 * rerun adds nothing. `authorization` is the world's system principal, with a ceiling covering every
 * class the partitions hold (a hidden row is a sequence gap).
 */
export async function rebuildWorldGraph(
  authorization: RuntimeAuthorizationContext,
  scope: {
    readonly tenantId: TenantId;
    readonly worldId: WorldId;
    readonly timelineId: TimelineId;
    readonly partitions: readonly { readonly partitionId: PartitionId; readonly spaceId: string }[];
  },
  ports: WorldGraphRebuildPorts,
): Promise<{ readonly events: number; readonly changed: number }> {
  const graphScope = {
    tenantId: scope.tenantId,
    worldId: scope.worldId,
    timelineId: scope.timelineId,
  };
  const partitions = [...scope.partitions].sort((left, right) =>
    compareUtf16(left.partitionId, right.partitionId),
  );
  let events = 0;
  let changed = 0;
  const partitionScope = (partitionId: PartitionId) => ({
    tenantId: scope.tenantId,
    timelineId: scope.timelineId,
    partitionId,
  });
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
    const batch = projectGenesis(state, {
      eventId: genesis.eventId,
      simulationTime: BigInt(genesis.simulationTime),
    });
    if (!isEmptyGraphBatch(batch)) changed += await ports.store.project(graphScope, batch);
    events += 1;
    break;
  }
  for (const partition of partitions) {
    let from = 1n;
    for (;;) {
      const page = await ports.events.readPartition(partitionScope(partition.partitionId), {
        from,
        to: from + REBUILD_PAGE - 1n,
      });
      const projected: WorldGraphEvent[] = [];
      for (const event of page) {
        if (event.privacyClass !== "public_scene") continue;
        const kernel = (event.payload as { kernelEvent?: unknown } | null)?.kernelEvent;
        if (event.type === WORLD_GENESIS_CREATED || kernel === undefined) continue;
        const decoded = plainValue(decodeCanonicalNode(kernel as never)) as Rec;
        projected.push({
          eventId: event.eventId,
          type: event.type,
          spaceId: partition.spaceId,
          simulationTime: BigInt(event.simulationTime),
          payload: decoded.payload,
        });
      }
      events += projected.length;
      changed += await flush(ports.store, graphScope, projected);
      if (BigInt(page.length) < REBUILD_PAGE) break;
      from += REBUILD_PAGE;
    }
  }
  return { events, changed };
}

async function flush(
  store: WorldGraphStore,
  scope: WorldGraphScope,
  events: readonly WorldGraphEvent[],
): Promise<number> {
  const batch = projectWorldEvents(events);
  return isEmptyGraphBatch(batch) ? 0 : store.project(scope, batch);
}
