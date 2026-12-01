# World graph

**Status:** issue 543, part 1 (projection, rebuild, temporal validity). The traversal read follows in part 2.
**Contract:** `packages/contracts/src/graph/` (`@clockgrove/contracts`).
**Storage:** migration `0096_world_graph.sql`.
**Code:** `packages/application/src/world-graph.ts`, `packages/persistence/src/postgres-world-graph.ts`.

The world graph answers graph-shaped questions about public world facts (who is whose parent, where something is, which event put a fact there) from relational tables. Each edge is typed and time-bounded, carries the evidence that put it there, and has an access class (RW-0604). It is a projection: PostgreSQL's journal (`clockgrove.events`) stays the authority, and the graph can be rebuilt from it at any time.

## Tables

| Table | One row per | Key |
| --- | --- | --- |
| `clockgrove.graph_nodes` | world object or space a projected event names | tenant, world, timeline, `node_id` |
| `clockgrove.graph_edges` | projected fact | tenant, `edge_id` |
| `clockgrove.graph_evidence` | event that opened (`source`) or ended (`ended`) an edge | tenant, `edge_id`, `role` |

- **Node:** `node_id` is the world object ID or space ID. `node_kind` is `actor` (an entity with needs), `object` (any other entity) or `space`. `first_event_id` is the event that first named the node; a node keeps its first row.
- **Edge:** `edge_type`, `from_node`, `to_node`, `source_event_id`, then the times:
  - `valid_from` and `valid_to` are simulation time.
  - `recorded_from` and `recorded_to` are the `recorded_at` of the opening and ending events, copied from their journal rows.
  - `ended_by_event_id` names the ending event, and `superseded_by` the edge that replaced this one.
  - `edge_id` is `<source event ID>#<ordinal>`, where the ordinal is the edge's position among the edges that one event opens.
- **Access class** on every row is the `privacy_class` of the event it cites. Only public world events project, so every row is `public_scene` today. What an actor perceived stays private cognition, and subjective edges (`trusts`, `likes`, `avoids`) live in relationships, not here.

## The projection table

`GRAPH_PROJECTION` is the closed list of public world events that project; any other event type projects nothing. The edge types are closed too: `parent-of`, `member-of`, `located-in`, `asserted`, `supports`, `contradicts`, `derived-from`, `promised`.

| Event | Effect | Edge |
| --- | --- | --- |
| `WorldGenesisCreated` | open, per birth entity in object-ID order | entity `located-in` its `locationId`, or its `spaceId` |
| `lifecycle.born` | open | `gestatingParentId` `parent-of` `childId`; `coParentId` `parent-of` `childId` |
| `location.changed` | open | `objectId` `located-in` `locationId`, or the event's space when it is null |
| `object.created` | open | the object `located-in` its `locationId`, or its `spaceId` |
| `object.retired` | end | the object's open `located-in` |

Placement at birth reads the world state reconstructed from the stored birth (`reconstructBirthState`), so seed commands, already folded into that state, project nothing of their own.

## Temporal validity

`located-in` is functional: a subject has at most one open `located-in`. A new `located-in` edge closes the subject's open one. The closed edge's `valid_to` becomes the new edge's `valid_from`, its `recorded_to` the new event's recorded time, and its `superseded_by` the new edge. An `end` effect closes the open edge with no successor. Closed edges stay readable: the fact as of simulation time `t` is the edge with `valid_from <= t` and either a null `valid_to` or `valid_to > t`. An event closes only an edge whose source event the journal holds before it.

## Writers

Only the world's system principal, `system:world:<world>` (0017), writes graph rows, through `clockgrove.project_world_graph(tenant, world, timeline, batch)`. It writes in two places:

- **In the transaction that commits the causing event.** A committed world command's kernel step projects its events (`WorldCommandAppend.graph`). The journal writes them after `append_command` and switches the transaction-local principal and ceiling for that one statement, then restores the caller's (`writeWorldGraphInTransaction`). Provisioning writes the birth's placement after `WorldGenesisCreated`, in the genesis transaction. A command whose events project nothing runs no extra statement; one that projects runs three.
- **The rebuild** (`rebuildWorldGraph`), under the same principal. It projects the birth's placement first, then reads every partition's events through `JournalRangeReader` in pages of 2,000, partitions in ID order. Each page goes through the same projection and writer. Worlds older than 0096 get their projection this way, once per world (the backfill job follows in part 2).

Row-level security enforces the writer: an insert must come from that principal, as the session principal, and cite an event of the same tenant, world and timeline whose privacy class is the row's access class. An edge's recorded time must equal that event's. An edge only closes, once, and nothing else about it changes (`guard_graph_edge`, `CG006`). No graph row can be deleted or truncated.

**Redelivery and rebuild are idempotent.** An `open` whose edge ID exists, an `end` whose event already ended an edge of that subject and type, and a node already present change nothing. A rebuild over a complete projection adds nothing. Every value comes from the journal and none from the clock, so a rebuild into empty tables writes the same bytes.

## Readers

A row is visible only when `runtime_can_access(tenant_id, access_class)` holds: the reader is a member of the tenant, and its ceiling admits the row's access class.
