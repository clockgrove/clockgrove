# Darkness

Set `dark: true` on a space to block sight without a burning light. Its optional
`lights` list names distinct other spaces reached by outgoing exits. A light burning
here also illuminates those neighbours, with no further spread. Mark an exit
`lit: true` to allow travel in darkness even before a visitor learns the passage.
Unique reciprocal exits pair automatically. For parallel passages, set `reverse`
on either exit to the return exit's name. Each exit can have only one partner.

Set `light: true` on an entity to make it a light source.
