# Tallowmere pack (`clockgrove.tallowmere@1.5.0`)

## Purpose

An original social world in the MOO genre: a lamp-lit market town whose residents talk, build and
govern together. Its places, characters and text are written for Clockgrove and taken from no
existing game or world. Every identity uses the `tallowmere.` prefix.

[Guests](../../docs/world-and-play.md#player) join the shared space (`sharedGuests: true`) in the Lamplit Square. The visitor policy's
`commons` record lets them claim plots, build rooms on vacant lots, make things from the town's
finite stores and vote on the market's hours.

## Contents

- a hub of four public rooms joined both ways from `tallowmere.square` (Lamplit Square, the entry
  space): `tallowmere.tea-house` (Kettle House), `tallowmere.notice-hall` (Notice Hall) and
  `tallowmere.market` (Covered Market);
- `tallowmere.yard` (Builders' Yard), reached from the square, with two claimable plots,
  `tallowmere.east-plot` and `tallowmere.west-plot`;
- six vacant lots `tallowmere.lot-1` to `tallowmere.lot-6`, each refusing entry, with no exits and
  no exit leading to them until someone builds there;
- `tallowmere.cat` (Wick), a placed mobile subject with needs (trait `tallowmere.thirst`), and a
  scripted memory of the trough (`cognition/memory.json`);
- `tallowmere.trough`, a water holder in the square;
- `tallowmere.bell`, a stationary object in the `interpreted` Conversation mode bound to the
  `tallowmere.bell-voice` embodied-dialogue capability;
- rule `tallowmere.lamp-mist` (schedule trigger), emitting a weather command intent;
- clock, behaviour and visitor policies, and a `weather` random stream.

The actors exist because the shared conformance suite requires that coverage of every committed
pack; the square is the only space with a region. The manifest lists no assets.

## Commons

- Builders and residents are both the `world-member` role, which every admitted guest holds.
- A builder may claim one of the two plots, then build from a space they own onto the next free lot
  in order (`lot-1` first), naming the exit there and the way back. Owners may describe, share and
  set who may enter their rooms.
- An owner may give a plot or room up from anywhere, and an untended one lapses after 30 days
  ([claims](../../packages/domain/docs/claims.md)). Building, describing, sharing, setting access,
  making something there or `keep` by any owner starts the 30 days again; a look warns the owner
  from 7 days before. An unowned room clears and its lot is free again, unless another room is
  entered through it; then it stays, open to all, for any builder to claim. There are only six
  lots, so a month without a visit frees one; both numbers are authored choices.
- The market holds 12 river clay, 12 marsh reed and 8 rendered tallow, for the whole world.
  Recipes: a clay lamp (2 clay, 1 tallow), a reed basket (3 reed) and a dipped candle (2 tallow,
  1 reed). A maker may rename what they made.
- Setting `tallowmere.market-hours` on the Covered Market: `day` (06:00 to 18:00, initial) or
  `evening` (12:00 to 24:00), over a 24-hour day. Outside its hours the market refuses entry with
  its `closedReason`. Any resident may propose the other option; the proposer's vote counts as
  yes. Those eligible at proposal time have 24 world hours to vote. Two yes votes
  and more yes than no pass the motion. It ends early if the remaining votes cannot change the result.

## Scenario

`scenarios/tallowmere-hub.json` (golden `goldens/tallowmere-hub.json`) runs per PR. It submits one
weather command through the bell's `tallowmere.bell-voice` binding and the same command by the cat,
then advances 70 seconds. It asserts:

- the bell's command is accepted;
- the cat, which holds no such binding, is refused `CAPABILITY_NOT_HELD`;
- the cat uses its scripted memory, reaches the trough and drinks twice;
- `tallowmere.lamp-mist` fires at 120000 and its weather command commits;
- replay reproduces the final state.

## The price of a barrel

Walk through the yard exit and look. The cooper asks six coins for a barrel. Set two of
the three oak logs aside with `play_act.action` (`kind` of `amount-divide`, `objectId` of
`tallowmere.oak`, `quantity` of 2). Look again. With one log left in the stave pile, the
cooper adds two coins for replacement oak and one for the risk of a late raft. The sawyer
thinks the raft is on time. Join the logs back into the original pile to restore the price.
