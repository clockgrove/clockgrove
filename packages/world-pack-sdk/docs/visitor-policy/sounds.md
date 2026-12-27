# Standing sounds

Each `standingSounds` entry has a unique `id`, a `radius` (nonnegative safe integer
counting outgoing exits through accessible spaces), and three visitor texts,
`description`, `stopped` and `returned`. Give exactly one listed source, a fixed
`spaceId` or an `entityId` that moves with the object, including when carried or
placed inside a container.

Set `silentWhenLit: true` to silence a sound whenever the source room is lit,
including by daylight or light from a neighbour. The optional `silentWhenBurningIn`
list names distinct visitor spaces. A burning light in any listed space also
silences the sound.

Use `fromByExit` to map exit names to phrases, for example
`{"north":"from the north","down":"from below"}`. A distant listener hears
the description followed by a space and the phrase for the first exit on a
shortest route toward the source. Exit order breaks ties. Without a matching
phrase or route, listeners hear the description alone.
