# Families of visitor act

What a visitor can do in a living world is a file per family of act (carrying, speech), so features
merge side by side.

[word-budget]: # (29)

## Where things are

| File | What it holds |
| --- | --- |
| `packages/kernel/src/visitor/families/<id>.ts` | Its pure rules and refusals |
| `packages/application/src/visitor/families/<id>.ts` | Its commands, reads, records and replay |
| `families.list.ts` beside each | Every file there: made by `scripts/source-lists.mjs`, never committed |
| `family.ts` and the rest beside them | What a family is, and shares |
| `apps/runtime/src/guest-tools/families/<id>.ts` | What guest tools show, say and ask, if anything |
| `apps/runtime/src/visitor-looks/families/<id>.ts` | What it adds to a look, if anything |
| `apps/runtime/test/guest-shared-words/<id>.ts` | Its words' case |
| `apps/runtime/test/goldens/guest-mcp-surface/tools/<tool>/<id>.json` | Its recorded acts, if any, in `shared_commons` and in `play_act` |

The application's `act.ts` is one act's locked state and its answers. The kernel's
`things.ts` finds things by name, `knowledge.ts` holds what a visitor knows, `scene.ts` reads out
scenes. `world.ts`, `world-command.ts`, `visitor-command.ts` and
`shared-play.ts` keep entry points and wiring.

[word-budget]: # (148)

## Using a thing

Check the resolved, reachable thing with `isAsh` before using its original properties.
Both offers and decisions use `usableResource`, `usableCondition`, `usableProperty` and `usableFact`.
The family check rejects raw reads. Only amounts can read the residue count for
physical division. Replay carries the ash reading and fuel to each part.

[word-budget]: # (54)

## Adding a family

1. Write its file in both packages. Each adds the id to `VisitorFamilies` and exports `<id>Family`.
   `sensing.ts` is a short pair. `offers` lists its open acts for a
   player's [own words](../../../docs/protocols/visitor-anchors.md), with `asks` for operands.
   Wrap the builder in `offersFrom`. Its `things` are the perceived things that pass
   `canOfferMatter`. Use `perceived` only for acts independent of matter, such as looking
   or showing. Judge the submitted command against the actual state.
   Give kernel acts [`lengths`](../../../docs/protocols/time-with-play.md). List permanent zeros in
   `timeless`. Packs may override other zeros.
2. Give each event type its row, in
   [a schema file of its own](../../domain/docs/sections.md#event-types).

Families that share a command or event type, as commons, plots and trades do, are asked by `order`,
then by id.

[word-budget]: # (88)

## What the check refuses

`scripts/check-visitor-families.mjs`, part of `pnpm check`, names the file when it exports
no family of its name, families share an id, a family is in one package only, a family reaches another
or an entry file, an application family bypasses `offersFrom`, or a rule goes into an entry file
or a look's builder.

[word-budget]: # (52)
