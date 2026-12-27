# Guests in the shared space

Set `privateGuests: true` alone to let [guests](../../../../docs/protocols/mcp/guest-play.md) start
private worlds and invite friends while the town stays closed. Set `sharedGuests: true` to open the town.
By default `privateGuests` follows `sharedGuests`, so an open town offers both unless you set
`privateGuests: false`. With neither flag guests cannot enter living worlds.

Set `livingOnly: true` to refuse starts through the old private-game engine. Players use `play_start` for a private world. This setting grants no access.

Optional `guestMedia` grants guests distinct kinds within `allowedMedia`, charged to the owner's budget.
It applies to [private games](../../../../docs/protocols/private-games/media.md) even without `sharedGuests`.
Without `guestMedia`, guests get words alone.

```json
"guestMedia": ["ambient_sound", "voice"]
```

- Optional `maximumPlayers`, an integer from 1 to 1024, limits how many visitors have a place in the
  world at once. While it is full, a new visitor's join is refused until someone
  [leaves](../../../../docs/protocols/visitor-anchors.md#leaving). Absent, any number may join.
