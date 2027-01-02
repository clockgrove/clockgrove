# Bellwater

The tide used to announce itself twice in the sounding hut. First a bronze
bell would ring, then a pale stone would catch the light. The hooks are
empty now. Can you bring both treasures home?

## Start in the hut

From the repository root, run

```sh
node packages/simulator/cli/clockgrove.mjs pack validate --pack examples/world-packs/bellwater
pnpm dev:world --pack examples/world-packs/bellwater
```

Call [play_start](../../../docs/protocols/mcp/play/play_start.md) over `/mcp`.
Keep your token. To play together, pass the [invitation](../../../docs/world-and-play.md#invitation)
to one friend for `play_join`. Your world waits for you between acts.

Use `play_act` with the IDs in your look. Talk to the hermit, pick up the
lantern with `carry`, then `go` through the mouth and `listen`. Give the
tuning fork to the hermit with `carry` and `act: "give"`.

- Bring the key for the stairs. The span bears two kilograms on the way out.
- Light the lantern before entering the kiln. Use it to open the wax latch.
- At home, `put` each treasure on the hooks. Check `play_games` for the shared
  score. Either player can hang either treasure.

## What changed on the two winning walks

The [solo and party replays](../../../apps/runtime/test/living-bellwater.journey.postgres.test.ts)
use the same exits, objects and handoff. The living world reports these differences.

- Guest tokens and invitations identify players. Time advances with play, so
  answers carry elapsed time and observations instead of turn numbers.
- The tinker borrows the key, takes a pin from the roost, swaps it for the tide bell in the gallery
  and carries the bell to the choir. He returns the key to the hut. Each step takes ten seconds of play.
  The cups ring within earshot of the mouth and seep. Back at the hut, ask the tinker
  “Where did you find the tide bell?”
- The hermit's description carries the route clue. With models off her reply
  gives the request. Returning the fork transfers it as a gift.
- The game uses physical mass and directed passage conditions. Refusals report
  load, darkness or a missing condition. The hut's space ID is `bellwater.base`
  so the world starts in the room of the first conversation. Exit names stay the same.
- Both stones have distinct names and IDs. A bare “stone” identifies neither.
  Choosing the pearl uses its ID because a living group hides individual members.
- Deposits are placements. Bringing a treasure into the hut or dropping it for
  a friend earns nothing. Each treasure on the hooks earns one shared point.
  Both players see the win at two in the game record, without individual credit
  or a separate announcement naming the last player.
