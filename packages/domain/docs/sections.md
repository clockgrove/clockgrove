# Sections of world state

What a feature adds to a world is one file, `packages/domain/src/sections/<id>.ts`, so two features
that each add some merge with no conflict. What a pack's visitor policy says for a feature is
declared the same way ([visitor declarations](../../world-pack-sdk/docs/visitor-declarations.md)).

[word-budget]: # (43)

## Where things are

| File | What it holds |
| --- | --- |
| `src/sections/<id>.ts` | One section: its fields, checks, events, reducer and what a command reads |
| `src/section.ts` | What a section is |
| `src/section-list.ts` | Every section's parts, each in one order |
| `src/state-checks.ts`, `src/decode.ts` | What sections check and read with |
| `src/world.ts` | What every world has, and the checks and reducer that ask the sections |

[word-budget]: # (79)

## Adding a section

Write its file. Two `declare module` blocks give the types: the section's id and what it adds, in
`WorldSections`, and its fields, on `WorldState`, `WorldEntity` or `WorldBehaviorPolicy`. Export
`<id>Section`. `commons.ts` is a short one to copy, and `trades.ts` one with events.

- `check` refuses a bad field. A state's field with no `change` is checked whole when it changes.
- `ends` is for a list whose last record takes the field with it. `private` keeps a field out of the
  physical state and its hash.
- `decode` lets a scenario give the field.
- `kept` says when a thing that becomes another type keeps the field.
- `command` names the fields of the state a command reads before it loads its place.
- `order` matters only when one mistake must be named before another.

The world's header row holds a new field of the state with no change to storage. A module that a
section imports must not import `world.ts` as it loads, only its types.

[word-budget]: # (170)

## The list

`sections.generated.ts` exports each file. It is never committed, because two branches that each add
a line to one place conflict. `scripts/feature-lists.mjs` writes it, and whatever checks, tests, runs
or bundles the sources runs that first. An editor that misses a new file needs
`node scripts/feature-lists.mjs`.

[word-budget]: # (48)

## Package exports

- `packages/domain` and `packages/kernel` export what their modules mark: `// package-export: *` as a module's first line exports all of it; `// package-export` (or `// package-export as Name`) directly above a declaration exports that name.
- `scripts/source-lists.mjs` makes those exports and the lists of visitor families, as git-ignored `*.list.ts`. Installs, `pnpm` scripts, tests and builds run it. In an editor, a new file shows after the next `pnpm` command.
- `scripts/check-feature-lists.mjs` refuses a hand-kept list there, and an event type whose schema file is missing or misspelled.

[word-budget]: # (90)

## Event types

An event type the database must know has a schema file of its own, which only adds rows:

- `03_journal_event_<type>.sql`, in `clockgrove.event_type_uses`: replay gives `replayed` types, perception also `perceived` ones, and recall may quote `recalled` ones.
- `08_cognition_event_<Type>.sql`, in `clockgrove.cognitive_event_types`, which the trigger `cognitive_events_type` holds each cognitive event to.

A new type also needs a [named upgrade](../../../docs/runbooks/database.md#schema-upgrades) that inserts its rows. No runtime role reads either table.

[word-budget]: # (70)

## What is refused

The compiler names a field, event or reducer that a section adds and leaves out.
`scripts/check-feature-modules.mjs` names a file that exports no section of its id, and a shared file
that names a feature's field or event. `scripts/check-feature-merges.mjs` adds two made-up features
on two branches of a scratch clone, merges them and runs the result. `pnpm check` runs all three.

[word-budget]: # (64)
