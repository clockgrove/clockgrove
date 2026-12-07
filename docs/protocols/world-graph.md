# World graph

| Part | Location |
| --- | --- |
| Contract | `packages/contracts/src/graph/` (`@clockgrove/contracts`) |
| Schema | `db/schema/09_graph.sql` (tables, writer, traversal) |
| Code | `packages/application/src/world-graph.ts`, `packages/persistence/src/postgres-world-graph.ts`, `apps/runtime/src/graph-inspector.ts` |

The world graph projects relationships from canonical journal events. Each edge records its validity, evidence and access class.

## Extraction proposals

Decode up to 512 claims or identity links per source. Half-open byte spans are page-relative for PDFs. Proposal IDs hash the source, span and extractor version. Claim and edge IDs also bind tenant, world, timeline and source ID. Private proposal text, decisions and graph projections require the source space’s current membership ceiling. A private assertion can cite a public world fact.

## Tables

| Table | One row per | Key |
| --- | --- | --- |
| `clockgrove.graph_nodes` | world object or space a projected event names | tenant, world, timeline, `node_id` |
| `clockgrove.graph_edges` | projected fact | tenant, `edge_id` |
| `clockgrove.graph_evidence` | event that opened (`source`) or ended (`ended`) an edge | tenant, `edge_id`, `role` |

- **Node.** `node_kind` is `actor` (an entity with needs), `object`, `space` or `household`. An
  entity or space uses its ID. A household uses `household:` plus the hash of its canonical ID.
  `first_event_id` is the earliest journal event that names the node. A node changes only to name
  an earlier first event (`guard_graph_node`, `CG006`); a rebuild does this when the command path
  projected later events first.
- **Edge.** `edge_type`, `from_node`, `to_node`, `source_event_id`, and:
  - `valid_from`, `valid_to`: simulation time;
  - `recorded_from`, `recorded_to`: the `recorded_at` of the opening and ending events;
  - `ended_by_event_id`: the ending event; `superseded_by`: the edge that replaced this one;
  - `edge_id`: `<source event ID>#<ordinal>`, the ordinal being the edge's position among those
    one event opens.
- **Access class** on every row is the `privacy_class` of the event it cites. Only public world
  events project, so every row is `public_scene`. Perceptions stay private cognition, and
  subjective edges (`trusts`, `likes`, `avoids`) live in relationships.

## The projection table

`GRAPH_PROJECTION` is the closed list of events that project; any other event projects nothing.
Edge types are closed too: `parent-of`, `member-of`, `located-in`, `asserted`, `supports`,
`contradicts`, `derived-from`, `promised`.

| Event | Effect | Edge |
| --- | --- | --- |
| `WorldGenesisCreated` | open, per birth entity in object-ID order, then lifecycle ties | entity `located-in` its location or space, plus seeded `parent-of` and `member-of` |
| `lifecycle.born` | open | parents `parent-of` child, child `located-in` the gestating parent's space and `member-of` the parent's household |
| `location.changed` | open | `objectId` `located-in` `locationId`, or, when null, the mover's own `spaceId` (not the event partition's space) |
| `object.created` | open | the object `located-in` its `locationId`, or its `spaceId` |
| `object.retired` | end | the object's open `located-in` |

Birth placement reads the world state reconstructed from the stored birth
(`reconstructBirthState`), so seed commands project nothing of their own. Node kinds and spaces
come from world entities: the command path reads the state its kernel step started from; the
rebuild reads the birth state plus the entities earlier events created. Both agree, since an
entity's kind and space never change.

## Temporal validity

`located-in` is functional: a subject has at most one open `located-in`. A new one closes the open
one: the old edge's `valid_to` becomes the new `valid_from`, its `recorded_to` the new event's
recorded time, and its `superseded_by` the new edge. An `end` effect closes the open edge with no
successor. The fact at simulation time `t` is the edge with `valid_from <= t` and `valid_to` null
or `> t`. An event closes only an edge whose source event the journal holds before it.

## Writers

Only the world's system principal, `system:world:<world>`, writes graph rows, through
`clockgrove.project_world_graph(tenant, world, timeline, batch)`, in two places:

- **The causing event's transaction.** A committed world command's kernel step projects its events
  (`WorldCommandAppend.graph`). The journal writes them after `append_command`, switching the
  transaction-local principal and ceiling for that statement and restoring the caller's
  (`writeWorldGraphInTransaction`). Provisioning writes birth placement after
  `WorldGenesisCreated` in the genesis transaction. A command that projects nothing runs no extra
  statement; one that projects runs three.
- **The rebuild** (`rebuildWorldGraph`), as the same principal. It projects birth placement, then
  reads every partition's events through `JournalRangeReader` in pages of 2,000, partitions in ID
  order, writing each page before reading the next. It returns a `cursor` (each partition's next
  sequence) to resume from; `maxPages` bounds one run. A resumed run reads earlier events without
  writing, for the entities they created. No runtime code, job or schedule calls it: a caller that
  needs a rebuild wires its own.

Row-level security enforces the writer: an insert must come from that principal as session
principal and cite an event of the same tenant, world and timeline whose privacy class is the row's
access class. An edge's recorded time must equal that event's. An edge only closes, once
(`guard_graph_edge`, `CG006`). No graph row can be deleted or truncated.

**Redelivery and rebuild are idempotent.**

- An `open` whose edge ID exists adds nothing. An `end` whose event already ended an edge of that
  subject and type changes nothing.
- A node keeps its row unless the batch names it from an earlier event.
- An `open` of a functional type, new or existing, still closes the subject's edge opened earlier
  in the journal.
- So a rebuild over rows the command path already wrote ends with the same rows as a rebuild into
  empty tables. Every value comes from the journal, none from the clock, so those rows are
  byte-identical.

## Readers

A row is visible only when `runtime_can_access(tenant_id, access_class)` holds: the reader is a
tenant member and its ceiling admits the row's class.

## Traversal

`POST /v1/runtime/graph/traverse` walks one world timeline's graph from a node. It needs
`runtime:world-inspect` in the request's exact scope and shares the inspector's per-principal rate
limit. Each authenticated, decodable request writes one `clockgrove.inspector_accesses` row with
subject `world-graph` and the start node as its entry. The request is strict:

```json
{ "schemaVersion": 1, "tenantId": "…", "worldId": "…", "timelineId": "…", "spaceId": "…",
  "startNodeId": "fixture.dependent", "edgeTypes": ["located-in", "parent-of"],
  "maxDepth": 4, "maxNodes": 256, "direction": "both", "asOf": "8726400500" }
```

- `direction` is optional: `out` follows edges from a node, `in` edges to it, `both` (default)
  either.
- `asOf` is optional, a decimal simulation time from 0 to 2^63 − 1. With it the walk reads edges
  valid then; without it, open edges.

The walk is breadth first, one statement (`clockgrove.traverse_world_graph`), under the caller's
own authority. Row-level security drops rows of another tenant and rows whose class the caller's
ceiling lacks, so a walk never returns such an edge or a node reached only through one. World and
timeline are walk parameters, so other worlds' rows are never read. The read needs no
`operator_evidence`.

The answer lists every node reached, with kind and depth (fewest edges from the start), and every
edge walked. Each edge has its times, access class and evidence: the opening event, then the ending
event if closed. Each evidence event has its type, simulation and recorded times, and its command,
where the causal chain (`/v1/runtime/causal-chain`) starts. Simulation times are decimal strings;
recorded times are UTC to the microsecond.

**Bounds (owner decision):** depth 4, 256 nodes, 2 s statement deadline
(`GRAPH_TRAVERSAL_MAX_DEPTH`, `GRAPH_TRAVERSAL_MAX_NODES`, `GRAPH_TRAVERSAL_DEADLINE_MS`). Each is a
typed refusal, never a partial answer:

| Refusal | Status | When |
| --- | --- | --- |
| `graph_depth_exceeded` | 422 | `maxDepth` over 4, before any read |
| `graph_node_cap_exceeded` | 422 | `maxNodes` over 256, before any read; or the walk reaches more than `maxNodes` nodes, start included |
| `graph_edge_type_unknown` | 422 | an edge type outside the closed list, before any read |
| `graph_deadline_exceeded` | 503 | the statement ran past 2,000 ms (`statement_timeout`) |
| `graph_node_not_found` | 404 | the start node is absent or above the caller's ceiling |

- A request refused before any read writes no audit row, like a malformed one (400
  `invalid_inspection_request`). A walk refused over its node cap or deadline is audited `failed`.
- If the database's bound check (`CG029`) refuses a request the decoder admitted, the answer is
  still the typed refusal, never a 500. A bad direction or an empty edge-type list it refuses is
  400 `invalid_inspection_request`.
- Other codes are the inspector's: 401, 403 `authorization_refused`, 429 `inspection_rate_limited`,
  500 `inspection_failed`, 503 `inspector_unavailable`.

The database attack suite (`tests/database/authorization.sql`) calls the walk as principals of
other tenants and worlds and under ceilings lacking an edge's class.

## Household read

`POST /v1/runtime/actors/household` accepts `version: 1`, the four scope IDs, `actorId` and
optional `after` from the preceding `next`. It requires `runtime:world-inspect`. Each page holds
up to 64 edges. Public parent, child and household ties cite their source world event. The
actor's outgoing subjective ties cite their current revision and require `private_cognition`.
Without that ceiling, `subjective` is `withheld` and the page contains only public ties. The
inspector audits the actor ID and disclosure decision. This read is separate from world MCP.


Proposals: attribution; decisions require `runtime:world-operate`.

### Text extraction

Text/document ingestion runs the optional `graph-extract` workflow step after lexical publication.
An installed `clockgrove.graph-extraction-policy` resource supplies extractor identity/version,
claim and identity confidence floors (basis points), gateway alias/route bounds and call budget.
Without the policy or an available route, the source remains available with its lexical chunks.
`runSourceGraphExtraction` can re-run extraction for an available source when a route returns.
A completed `GraphExtractionRecorded` event is the recorded output: re-runs read it rather than
calling the model. The output and accepted claim projection commit in one PostgreSQL transaction.
Contradiction assessment selects only evidence IDs from current readable world-fact graph edges;
its result is recorded alongside the proposals. It never changes those facts.
Identity proposals remain subject to explicit operator decisions; the identity confidence floor
is available to policy callers, and does not grant the system operator authority.
