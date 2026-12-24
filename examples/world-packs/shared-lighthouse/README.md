# Shared lighthouse

This is the fixture lighthouse from `worlds/fixture` with one change. Its
visitor policy sets `sharedGuests: true`, so [guests](../../../docs/world-and-play.md#player) can join
its shared space instead of playing only private games. Every other resource
is a byte-for-byte copy. The pack has its own ID, `clockgrove.shared-lighthouse`.

## Places

Visitors start in the Lighthouse hall (`beacon.hall`). The Chart gallery
(`beacon.upper`) lies north of the hall, and the Lantern room (`beacon.tower`)
is up from the gallery. The Oil store (`beacon.store`) lies east of the hall
but is closed to visitors.

## Play it together

From the repository root, check the pack, then let AI players with goals
play it in one shared world.

```sh
node packages/simulator/cli/clockgrove.mjs pack validate --pack examples/world-packs/shared-lighthouse
clockgrove world playtest --pack examples/world-packs/shared-lighthouse --app claude-code --goals <file> --players N --shared
```

The pack is deployed nowhere. It exists for playtests.
