# Darkness

Set `dark: true` on a space to block sight without an active light. Its optional
`lights` list names distinct other spaces reached by outgoing exits. A light shining
here also illuminates those neighbours, with no further spread. Mark an exit
`lit: true` to allow travel in darkness even before a visitor learns the passage.
Unique reciprocal exits pair automatically. For parallel passages, set `reverse`
on either exit to the return exit's name. Each exit can have only one partner.

For conditional darkness, omit `dark` and set a nonempty `darkWhen` list.
For example, `"darkWhen": [{"phase":"night"},{"thing":"hall.window","state":"opened","value":false}]`
blocks unaided sight at night or while the window is closed. A phase matches
the current environment phase by name. A thing must name a declared entity.
Its state can be `broken`, `opened`, `burning` (for lights) or `gone`.
Omitting `value` tests for true. A local light or one reaching this space
from a neighbour still restores sight.

Give a light source both `flame` and `heat` flags. A lantern might have
`light: { flame: true, heat: true }`. A cold electric lamp might have
`light: { flame: false, heat: false, waterSensitive: true }`. Both illuminate
when lit. Only a flame can ignite things and only a heat source supplies warmth.
Water sensitivity defaults to the flame flag. Use the entity's existing
resource and consumption rules for a limited supply.

To describe the light, set `lightWords` on a space, for example
`"in the glow of the lamps"`. For spaces open to the sky, the visitor
policy can also give phrases by environment phase name, for example
`"phaseLightWords": {"night": "under the stars"}`. Space wording takes
precedence. Neither setting changes what a visitor can see.

A `dark` space or one with a `covered` sky keeps its own light. Even when a
lamp restores sight, the space inherits neither the phase phrase nor the light
band. Elsewhere, the environment supplies both unless a local `light` fact
takes precedence. The sky follows
rain unless fixed by the pack. A moving body of water supplies the current
depth, even when it has drained.
