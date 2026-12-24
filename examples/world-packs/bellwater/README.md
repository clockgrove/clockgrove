# Bellwater

The tide used to announce itself twice in the sounding hut. First a bronze
bell would ring, then a pale stone would catch the light. The hooks are
empty now. Can you bring both treasures home?

## Start in the hut

Try `talk` to hear the hermit's request. Take the lantern with `take lantern`,
then `go mouth` and `listen`. The tinker trades a little tin bird for things
that sing. You can take his finds from the choir.

- Use `go` with an exit name and `light` before entering darkness.
- Watch your load. To travel lighter, go back to the hut and `drop` an item.
- Use one object on another with `use <tool> on <target>`. Give the hermit
  her fork with `return tuning fork`.
- At the hut, `deposit tide bell` and `deposit pearl stone` earn one point
  each. Your view shows your share, the total and what's still missing.

## Install in a simulator host

From the repository root, check the source and explore every reachable
position. The second command prints a winning route, so save it for last
if you want to solve the cave yourself.

```sh
node packages/simulator/cli/clockgrove.mjs pack validate --pack examples/world-packs/bellwater
node packages/simulator/cli/clockgrove.mjs pack winnability --pack examples/world-packs/bellwater
```

Build and [seed the pack](../../../packages/simulator/docs/genesis.md).
Use its state, visitor policy and validated spaces to
[create a game world](../../../packages/simulator/docs/private-game.md#declare-a-game).
Keep `const cave = world.cave(issuer)` on the host. The hermit and the tinker
use fixed decisions and require no model.

An old drover sits in the drowned kiln. In a private game, `talk` to him there
(`characterId` `bellwater.drover`), with a question if you like. He tells only his own side: what he saw by your lantern or heard in
the dark, and what you said to him. With no model he pokes the ashes and says
nothing. Talking to him never moves a thing or earns a point.

[Host the cave](../../../packages/simulator/docs/private-game.md#host-a-cave-session)
with `cave.start()` per game. Serialize turns and save each accepted record before
acknowledging it. Bellwater declares `"visitors": { "maximum": 2 }`: two visitors can
play one game together, with the [invitations](../../../docs/world-and-play.md#invitation) of any
[private game](../../../docs/protocols/private-games/play-together.md).
