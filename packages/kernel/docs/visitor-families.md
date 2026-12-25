# Families of visitor act

What a visitor can do in a living world is a file per family of act (carrying, speech), so features
merge side by side.

## Where things are

| File | What it holds |
| --- | --- |
| `packages/kernel/src/visitor/families/<id>.ts` | Its pure rules and refusals |
| `packages/application/src/visitor/families/<id>.ts` | Its commands, reads, records and replay |
| `families.ts` beside each | One line per family, sorted by the formatter |
| `family.ts` beside each | What a family is |
| The other files beside them | What families share |
| `apps/runtime/src/guest-tools/families/<id>.ts` | What the guest tools show, say and ask of it, if anything |
| `apps/runtime/src/visitor-looks/families/<id>.ts` | What it adds to a look, if anything |

`act.ts` in the application is one act's locked state and the ways to answer it. The kernel's
`things.ts` finds a thing by name, `knowledge.ts` holds what a visitor knows, and `scene.ts` reads out
a scene. `world.ts`, `world-command.ts`, `visitor-command.ts` and
`shared-play.ts` keep entry points and wiring.

## Adding a family

1. Write its file in both packages. Each adds the id to `VisitorFamilies` and exports `<id>Family`.
   `sensing.ts` is a short pair. `offers` lists its open acts for a
   player's [own words](../../../docs/protocols/visitor-anchors.md), with `asks` for operands.
   The kernel's gives [`lengths`](../../../docs/protocols/time-with-play.md).
2. Add its line to both lists. The compiler refuses an unlisted family.
3. Run `pnpm format`, which sorts them.

Families that share a command or event type, as commons, plots and trades do, are asked by `order`,
then by id, never by place in the list.

## What the check refuses

`scripts/check-visitor-families.mjs`, part of `pnpm check`, names the file when a list and its
directory differ, families share an id, a family is in one package only, a family reaches another
or an entry file, or a rule goes into an entry file or a look's builder.

[word-budget]: # (314)
