# Darkness

Set `dark: true` on a space to block sight without a burning light. Its optional
`lights` list names distinct other spaces reached by outgoing exits. A light burning
here also illuminates those neighbours, with no further spread. Mark an exit
`lit: true` to allow travel in darkness even before a visitor learns the passage.
Unique reciprocal exits pair automatically. For parallel passages, set `reverse`
on either exit to the return exit's name. Each exit can have only one partner.

Set `light: true` on an entity to make it a light source.

To describe the light, set `lightWords` on a space, for example
`"in the glow of the lamps"`. For spaces open to the sky, the visitor
policy can also give phrases by environment phase name, for example
`"phaseLightWords": {"night": "under the stars"}`. Space wording takes
precedence. Neither setting changes what a visitor can see.

A place with a `covered` sky keeps its own light. Elsewhere, absent a local
`light` fact, the environment supplies the current light band. The sky follows
rain unless fixed by the pack. A moving body of water supplies the current
depth, even when it has drained.
