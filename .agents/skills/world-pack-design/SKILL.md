---
name: world-pack-design
description: Rules for designing Clockgrove world packs. Use when creating or changing a pack under worlds/, the world-pack SDK, archetypes, traits, components, spaces, rules, capabilities, seed commands, genesis, migrations, pack asset ids and presentation bindings, conformance goldens, world provisioning, or natural-language authoring that produces pack changes.
---

# World pack design

Packs make worlds expressive without leaking any one world into the engine or turning a pack into trusted code.

## Read first

These win over this page.

- `packages/world-pack-sdk/docs/`: source and compatibility, collections, migrations, hashing and output, refusal codes, fixtures.
- `packages/simulator/docs/genesis.md`, `conformance.md` and `cli.md`: seeding, the conformance suite, reference review, the `clockgrove pack` commands.
- `docs/protocols/world-presentation.md`: the world inputs a pack supplies and its asset ids.
- `docs/runbooks/runtime.md`, "Durable world provisioning and readiness".
- `worlds/fixture/README.md`: the fixture packs.

## World-agnostic engine

Platform code imports no world except `worlds/fixture` and `worlds/playground` (`scripts/world-boundaries.json`) and names no world's content; `pnpm check` fails otherwise. A real world's pack, art, style bible and goldens live in that world's own repository, built against a pinned Clockgrove commit; `node scripts/check-world-pack.mjs --pack <dir>` checks such a pack.

When adding a concept, ask whether every world needs it or only one, and whether the fixture could express the same contract with different nouns. The fixture's `beacon.` test world catches engine code that depends on reference-world names.

## Rules

- **Source builds one immutable artifact.** `buildWorldPack` turns source into a content-addressed `WorldPackArtifact`; installation pins it. Never install a mutable "latest".
- **Closed world.** Food and water come only from declared genesis inventory, rain collection, finite plant-stage yield, transfers from existing holders or declared finite boundary exchanges. Ecology `sources` are refused. Off-screen agents are declared world processes issuing ordinary validated commands.
- **Genesis is deterministic.** Pin the clock policy, named random streams, seed commands and their order, schedules, cognitive seeds and `expectedSeedProjectionHash`; seeding refuses a different hash.
- **Birth is idempotent.** Provisioning installs the pinned artifact, commits genesis and seed commands through the journal and verifies the seed projection. Only runtime-committed `WorldReady` makes a world routable. A retry never seeds twice. Never insert seed rows directly.
- **Content change, version bump.** Changing committed pack content raises the minor version, re-records `expectedSeedProjectionHash`, updates the pack version in its scenario and long-run documents, and regenerates goldens for review. The `@1` major pin stays.
- **Archetypes for shape, instances for identity.** Archetypes and traits declare defaults and ceilings; instances hold identity, containment, condition and exceptional restrictions. Mobility narrows world, space, role, archetype, instance; deny wins.
- **Bounded behaviour.** Declarative rules, known component operations and declared capabilities only. No code uploaded into a live world.
- **Assets are ids, not files.** A pack's `assets` entry is exactly `{ "id": "<identity>" }`. Asset files, style, licence and review belong to the client that draws the world.
- **Migrations are validated and planned by the SDK.** Applying them to installed worlds is Wave 7 work.
- **Authoring produces typed changes.** Natural-language authoring compiles to a validated changeset on a preview timeline, promoted as fresh intent (Wave 7). Exporting live changes into pack source is a separate, deliberate step.

## Packs generated from a brief

Use `node packages/simulator/cli/clockgrove.mjs pack from-brief --brief <file> --out <dir>`
for an offline graybox starting point, then run `node scripts/check-world-pack.mjs --pack <dir>`.
The generator consumes validated `world-brief/1` defaults and returns the brief check's field paths
for invalid input. It makes no paid or model calls and references no generated image, audio or
voice asset. See `packages/simulator/docs/world-brief.md`, "Generate a playable pack".

The generator owns the initial map and landmark coordinates, object states, colliders, silent
emitter descriptors, generated identities and references, Personality defaults, graybox bindings,
scripted talk, quest scenario, clock policy, random streams, seed commands,
`expectedSeedProjectionHash` and scenario reference. Narrative quest triggers remain narrative;
the generated scenario follows the path and ordered cue visits, while `dialogue.json` supplies
fixed lines for clients. The Conversation mode component's `scriptedLines` binds those replies
in native Talk without a model responder. The simulator executes movement and chapter questions,
including wakes with no movement cues. Generation into a fresh directory
is reproducible; it does not merge hand edits into an existing pack.

A person may refine the resulting pack's actors, Personality, scripted talk, quest and presentation
bindings. A later art pass replaces graybox bindings without moving any landmark or collider.
Keep physical layout in the map and simulation resources aligned; presentation never becomes world
truth. Map and presentation sidecars are authoring inputs, separate from engine resource schemas.
Changing committed simulation content still requires a minor version bump, updated resource hashes,
a fresh seed projection when affected, matching scenario versions and reviewed conformance
references. Re-run conformance after hand edits; keep the brief to reproduce the original layout.
Map walkability, reachability and emitter coverage checks belong to a separate Objective.

## Proving a pack

The shared conformance suite (`packages/simulator/test/conformance/`) runs under `pnpm test`: validation and build, reproducibility, immutability, seeding and golden match. Take the values to commit from the failure output (`conformance.md`, "Authoring values from failures"). The suite never writes goldens.

## Reject

Mutable "latest" installs, direct seed inserts, world-specific engine conditionals, magic resource sources, renderer IDs as domain state, live code upload, non-idempotent genesis, auto-exporting world history into pack source.
