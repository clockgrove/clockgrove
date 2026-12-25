# Visitor declarations

What a pack's visitor policy may say for one feature is typed and read in one file,
`packages/world-pack-sdk/src/declarations/<id>.ts`, so two features that each add some merge with no
conflict. `src/visitor-policy.ts` keeps what every policy has: its spaces, the ways between them and
its things.

[word-budget]: # (47)

## Adding one

1. Write the file. Two `declare module` blocks give the types: the fields it adds, in
   `VisitorDeclarations`, and the fields themselves, on `VisitorPolicy`, `VisitorSpace`,
   `VisitorExit` or `VisitorEntity`. Export `<id>Declaration`, with a reader for each field.
   `carrying.ts` is a short one to copy, and `light.ts` adds to all but the policy itself.
2. When an act reads the field, add its type in
   `packages/kernel/src/visitor/declarations/<id>.ts`, on the same interfaces of `visitor/map.ts`.

A reader is given the value, its path and what was read before it. It returns the field or refuses
the pack. `agrees` checks fields against each other. `order` is the place among the others: below
zero comes before the spaces and things are read, and none given comes last. A pack with several
mistakes is refused for the first in that order, so a change of `order` changes what an author reads.

The lists of both directories are written, and a part left out refused, as for
[sections of world state](../../domain/docs/sections.md).

[word-budget]: # (164)
