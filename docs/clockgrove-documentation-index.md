# Clockgrove documentation index

Clockgrove is an engine: a library and toolchain that a world's developer embeds and runs in their own cloud account. It is not a service run for them. Its own test worlds are `worlds/fixture` and `worlds/playground`.

[word-budget]: # (40)

## Authority order

When two documents disagree, the higher one wins:

1. Accepted ADRs in [`docs/adr/`](adr/).
2. Protocol contracts in [`docs/protocols/`](protocols/) and package contracts in `packages/<package>/docs/`.
3. Runbooks in [`docs/runbooks/`](runbooks/).
4. The active wave plan in [`docs/waves/`](waves/), for sequencing and exit evidence only.
5. Agent skills in `.agents/skills/`: guidance, never authority.

The code is current behaviour. A document that disagrees with it is a bug: fix the document or file the defect. Record a real conflict between two documents as a new ADR; never pick the convenient one.

[word-budget]: # (88)

## Document map

| Path | What it holds |
| --- | --- |
| [`AGENTS.md`](../AGENTS.md#documentation-map) | Agent rules and the per-package documentation map |
| [`README.md`](../README.md) | What Clockgrove is, quick start, where to go next |
| [`docs/world-and-play.md`](world-and-play.md) | What a world, player, time, act, game and invitation are |
| [`docs/adr/`](adr/) | Accepted decisions: actor decision ladder, CORS headers, field guides and counterfactual Why, incremental wave delivery, world personas and object mobility, test session reuse |
| [`docs/protocols/`](protocols/) | Wire and cross-package contracts: scene protocol, realtime projection, runtime world commands, rules on a live world, world inputs, world observation, gazette, world graph, changesets, conversations, conversation fibers, channels, context assembly, context ingestion, cognitive events, decision shadow, runs, capabilities, MCP, timelines, usage, shared contracts |
| `packages/<package>/docs/` | One contract per subsystem: kernel, domain, simulator, world-pack SDK, model gateway |
| [`apps/media-desk/docs/media-desk.md`](../apps/media-desk/docs/media-desk.md) | The optional media desk: requests, checks, refusals, cleaning, words, ports and HTTP routes |
| [`docs/protocols/media-desk.md`](protocols/media-desk.md) | The world's side of the media desk: how a client sends a file and who may, its settings and routes, and what it keeps |
| [`docs/runbooks/`](runbooks/) | Development, testing, design checklist, database, journal and replay, runtime, infrastructure, release |
| [`docs/policy/ai-content-disclosure.md`](policy/ai-content-disclosure.md) | How AI-made content is disclosed to players |
| [`docs/schemas/doc-validator-usage.md`](schemas/doc-validator-usage.md) | The ADR and wave-plan metadata validator (`pnpm run verify:docs`) |
| [`docs/waves/`](waves/) | Wave plans. Waves 6–9 are the active plans; Wave 9 is the open-source GA release. GitHub issues hold live status |
| [`BRAND.md`](../BRAND.md), [`STYLE.md`](../STYLE.md) | Brand and visual style for Clockgrove's own art |
| [`SECURITY.md`](../SECURITY.md) | Reporting a vulnerability |

[word-budget]: # (270)

## Fixed decisions

Changing one needs an ADR.

- Deterministic physical truth is separate from model-backed cognition. Models and tools propose; typed, authorized application paths mutate canonical state.
- Perception, testimony, belief and memory are actor-relative evidence, never global facts.
- Replay and explanation are product features: important behaviour is causally inspectable.
- PostgreSQL is canonical world history. Durable Objects, Queues, Workflows, indexes and client state are execution or rebuildable projection.
- Management authority (identity links, provisioning) and Runtime authority (world truth, participation, projection) stay separate inside one deployment.
- The engine never handles money ([usage](protocols/usage.md)).
- World birth installs one immutable pack artifact idempotently. Only a runtime-committed `WorldReady` makes the world routable.
- Genesis pins the clock policy, named random streams, seed commands, schedules and `expectedSeedProjectionHash`.
- Closed world: every resource increase has a journaled cause ([kernel ecology](../packages/kernel/docs/ecology.md#closed-world)).
- Identity is `Principal -> WorldMembership -> WorldPersona -> Presence`. Workspace membership is separate.
- Inventory and object mobility are local to one world and timeline. Mobility narrows world, space, role or persona, archetype, instance; deny wins.
- A logical actor implies no resident process, model call or Durable Object. One million logical actors per world is a qualification target.
- Privacy has five categories. Only `public_scene` enters shared projection ([shared contracts](protocols/shared-contracts.md)).
- The engine is world-agnostic. Platform code names no world but `worlds/fixture` and `worlds/playground`; `scripts/world-boundaries.json` lists the refused names and `pnpm check` enforces them.
- The loose-quadtree index and any renderer sit behind the spatial and scene contracts. Their identifiers never enter domain contracts.
- Development tools such as `clockgrove/pendulum` are external. Clockgrove builds, tests and runs without them.

[word-budget]: # (270)

## Terms

World, player, time, act, game and invitation are defined in [one page](world-and-play.md), and only there.

| Term | Meaning |
| --- | --- |
| World pack | The immutable, versioned definition a world is born from: spaces, actors, rules, policies and assets |
| Command | A typed request to change the world; authorized, validated, then accepted or refused with a reason |
| Event | A recorded fact that an accepted command produced |
| Journal | The ordered event history in PostgreSQL; the one durable truth |
| Timeline | One line of a world's history |
| World repository | A world's own repository: its pack, art and goldens, built against a pinned Clockgrove commit |
| Workspace | Administrative and resource-ownership boundary |
| World membership | Participation in one world |
| World persona | Durable in-world human identity and policy subject |
| Presence | One ephemeral connection in a space |
| Mobility | Object movement within one world |
| Logical actor | Durable addressable entity; not a process or a guaranteed model call |
| Runtime instance ID | Diagnostic identity of one disposable runtime incarnation; never product identity |
| Attribution | Authorship, agency and causation evidence |
| Field guide | Versioned, attributed knowledge for an authorized audience; never world truth |
| Counterfactual Why | A scoped hypothetical decision comparison; never a rewrite of history |

[word-budget]: # (242)

## Changing a decision

A decision change is complete when the same pull request updates:

1. the ADR that records it;
2. every protocol, package contract and runbook it affects;
3. the affected wave plans;
4. this index.

[word-budget]: # (60)
