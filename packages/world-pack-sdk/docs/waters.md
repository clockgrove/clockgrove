# Water levels

A living pack with a behavior policy can declare `waters` on its visitor policy.
Give each flooded space one entry. Leave out the static `water` fact for that space.
Here the mill has an exit called `up` and a living fastening called `sluice`.

```json
{
  "waters": [
    {
      "spaceId": "mill",
      "levels": [
        "The floor is dry.",
        "Water covers your boots.",
        "The water is knee-deep.",
        "Water covers the stairs."
      ],
      "level": 0,
      "deepAt": 3,
      "every": 2,
      "driver": { "fasteningId": "sluice" },
      "closes": [{ "exit": "up", "above": 2 }]
    }
  ]
}
```

`level` starts at the given index in `levels`. Index zero is dry. Wet marks below
`deepAt` are shallow and the rest are deep. Write a public description for each mark.
Choose a positive integer `every` in world decision intervals. At each such boundary
the driver moves the water by one mark, stopping at either end.

| Driver | Direction |
| --- | --- |
| `"rise"` or `"fall"` | Up or down with world time |
| `"rain"` | Up in rain, down when dry |
| `{ "fasteningId": "sluice" }` | Up while open or broken, down while fastened |

Each optional `closes` entry names a local exit and the last passable mark.
Water closes the way and its paired return strictly above that mark.
Omit the list for water that leaves every way open.
