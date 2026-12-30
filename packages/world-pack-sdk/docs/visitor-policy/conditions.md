# Conditions on state changes

The optional `stateConditions` array can contain one row per visitor entity and
destination state (`picked-up`, `found`, `marked`, `broken`, `opened` or `consumed`). For example,
a hidden object can require darkness and a sound before a visitor can find it.

```json
{
  "entityId": "beacon.larder",
  "state": "found",
  "actions": ["listen", "touch"],
  "dark": true,
  "soundId": "hum",
  "reason": "You need to follow the hum in darkness."
}
```

Supply a visitor-safe `reason` for refusal. All supplied conditions must hold at
the time of the change. Set `dark` to true for darkness or false for light in
the acting visitor's room. A `soundId` must name a standing sound whose source
must still exist and whose sound must be unsilenced.

For `picked-up`, omit `actions`. The condition applies when taking a loose object.
For other states, `actions` accepts any one of a nonempty list of distinct actions
from `listen`, `touch`, `smell`, `taste`, `strike`, `pry`, `open`, `consume` and `referee`. For opening or consuming,
include the [named uses](uses.md) allowed to cause that change. A referee
blow counts as `strike`. Conditions preserve existing object permissions.
The `found` state belongs to the individual visitor and requires `discoverBy`.
Omitting `actions` uses that sense for discovery. An explicit list can allow
either sense or permit the referee to discover the object with `referee`.

- For a living visitor, an exit can require a listed thing. For example,
  `"requires": {"entityId":"beacon.key","state":"held","reason":"Bring the key."}`
  checks that the moving visitor holds the key. Use `burning` for a light the visitor
  holds lit, or `opened` for a target already opened here. Only this direction is checked.
