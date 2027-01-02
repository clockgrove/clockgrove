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

## Hear the rim in a free clip

Give the standing sound below the rim the description `A hum` and set
`fromByExit` to `{"down":"from below"}`. The listener at the rim hears
“A hum from below” while the source is audible.

Keep the three ten-second light beds in the picture look file. Add these
fields to its `radio` object alongside the voices. Use the place's displayed
name and the sound's description before the direction is added.

```json
{
  "places": { "Rim": { "ambience": "wind" } },
  "sounds": { "A hum": "hum" }
}
```

Set `sounds/set.json` to `{"wind":"wind.wav","hum":"hum.wav"}` and supply
[both files in the media settings](../../../../docs/protocols/settings.md).
The clip and radio play share the wind. When the listener hears the hum,
the clip mixes it over the wind and includes the listener's words in the
transcript. The clip loops or trims the recordings to ten seconds without
calling a model.

Without radio, use `"place:rim": "wind.wav"` in the look file's `sounds`
for space ID `rim`, with a ten-second recording. A set key of `heard:A hum`
works without a radio sound mapping. Places with no background use their
light bed. Darkness keeps the dark bed.
