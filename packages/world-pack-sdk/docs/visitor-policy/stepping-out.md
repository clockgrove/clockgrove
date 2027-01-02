# Stepping out

`steppedOutBody` selects what happens to a player’s body while they are away.

- `"live"` (default) keeps the body in play with its current instructions.
- `"out"` removes the body from its room and ends its instructions. It cannot act, perceive
  or be targeted. It lets go of lifts and drops things in place unless another body using
  the same persona still holds them there. It returns to that room empty-handed.
- `"follow"` follows the other player named at departure through ordinary exits, subject to
  the follower’s own permissions. If no other player in the room is named, the body stays
  live. Rousing events leave automatic following in force. Returning ends this order and
  keeps the room reached.

Stepping out never gives permission to skip time.
