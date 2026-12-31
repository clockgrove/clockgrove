# Commons

How visitors build, make things and vote.

A pack opts in with a `commons` policy on its visitor map (domain type `CommonsPolicy`).
`decideCommons(map, commons, actor, action)` returns either a fact and the state after
`applyCommonsFact`, or a refusal `{ code, reason }`. The reason is written for visitors and uses the
map's public names. Record the fact and replay it with `applyCommonsFact`. Decisions do not
read the clock or random streams.

## Who may do what

Omitted role lists default to `world-member`. A declared list replaces that default.

- Builders (a role in `builderRoles`) may `claim`, `keep`, `release`, `build`, `describe`, `share` and
  `access`.
  Otherwise the action is refused with `not-builder`. An owner without the role, given a share, may still
  `release` it.
- Residents (a role in `residentRoles`) may `make`, `name`, `propose` and `vote`.
  Otherwise the action is refused with `not-resident`.
- `claim` takes the actor's current space when it is unowned and either `claimable` or a built room. A
  builder holds at most one `claimable` plot.
- `keep` tends the claim on the actor's current space. `release` gives up any space the actor owns,
  from anywhere. When the last owner leaves, a built room stays or clears as the pack's
  `claims.standing` says ([claims](../../domain/docs/claims.md)).
- `build` adds a room from the actor's current space, which the actor must own or co-own. The room
  goes on the first unbuilt `lot` in policy order. The `exit` leads to the room and `returnExit`
  leads back. The builder owns the new room, so further rooms can be built from it.
- `describe` and `access` change a built room. `share` adds a co-owner to any owned space. All
  three need the actor to own the space. A space has at most `COMMONS_MAX_OWNERS` (8) owners, and a
  plot is shared only with someone who holds no plot. Entry is `open` or `invited`. `admit` replaces the list
  of admitted personas, at most `COMMONS_MAX_ADMITTED` (32). When `admit` is absent, the list stays
  the same.

## Exclusions

Any current holder of a claimable space or built room may use `exclude` or `unexclude`
with `spaceId` and `personaId` (the player's id or unique full name). An exclusion overrides
open entry and invitations. Sharing with a player lifts their exclusion. The last release or
a lapse ends all exclusions on that claim.

The kernel checks the permanent map in both directions, including built rooms and earlier
exclusions. The entrance and paths to differently held or public rooms must stay available.
A player in a dependent room must retain a way back. The application tries exits in map order
using the player's own movement rules and inventory. A successful move and the exclusion
commit together. If no safe move is possible the whole action is refused.
If the player stepped fully out and saved this room as their return point, their next visit starts at the public entrance.

## Refusals

| Code | Reason |
| --- | --- |
| `cuts-passage` | That would cut off the only way to another place or the way back. |
| `no-way-out` | They have no way out with what they carry. |
| `unknown-player` | Name one player in this world. |
| `no-commons` | This world has no commons. |
| `not-builder` | Only builders may change places here. |
| `not-resident` | Only residents may do that here. |
| `not-claimable` | <Space> cannot be claimed. |
| `owned` | <Space> already has an owner. |
| `has-claim` | You already hold a plot. |
| `not-owner` | No one owns <space>; build from a space you own. / <Space> belongs to someone else; its owner may share it with you. |
| `exit-taken` | <Space> already has an exit called <exit>. |
| `no-lot` | Every lot in this world is built. |
| `invalid-text` | Give a name of at most 64 characters and a description of at most 512. |
| `unknown-space` | That is not a place you can change. / That is not a place you own. |
| `already-shared` | <Space> is already shared with them. |
| `owners-full` | <Space> already has 8 owners, the most a place may have. |
| `has-claim` | They already hold a plot. (sharing a plot) |
| `admit-full` | A room may admit at most 32 people by invitation. |
| `same-exit` | The way in and the way back are both called <exit>; give them different names. |
| `unknown-recipe` | There is no such recipe. |
| `short-materials` | Not enough <material> remains. |
| `unknown-object` | There is no such thing. |
| `not-maker` | Only its maker may name it. |
| `unknown-setting` | There is no such setting. |
| `unknown-option` | <Setting> has no such option. |
| `no-change` | <Setting> is already <option label>. |
| `proposal-open` | A proposal on <setting> is already open. |
| `unknown-proposal` | There is no such open proposal. |
| `already-voted` | You have already voted on this. |

Text is trimmed before it is checked. Names may be at most 64 characters and descriptions at most
512. Both must be nonempty and contain no NUL character. The two exit names must also be different.

## Materials: a closed world

Each declared material has a finite `quantity`. `make` follows a recipe and puts the object, with
the id `made-<n>`, in the actor's current space. It is refused unless every input still has enough
material left: the declared quantity minus everything already consumed. The `make` fact lists the
consumed materials as the cause of the object. An object always consumes something, and the
state's `consumed` totals equal the sum of its objects' inputs. Nothing else creates objects or material. Only the
maker may rename an object with `name`.

## Votes

`propose` opens `proposal-<n>` for a setting option that is different from the current one, which is
the voted option or else `initial`. A setting can have only one open proposal at a time. The proposer
counts as a yes vote. Freeze the qualifying personas and required yes count at opening. A person who
qualifies later can vote on the next proposal. A vote passes if yes reaches the count and beats no.
Decide at the deadline, or sooner if unanimous remaining votes cannot change the outcome. A decision
starts any cooldown on the setting. Clock advancement visits each deadline in order, including during
catch-up. The same clock event settles the same proposals on replay.

Roles still apply. Check the current setting's terms for claiming, building and proposing. Count a
built room against each holder on building, claiming and sharing. An owner may always release a share.
Looks show each setting's id, name, selected option id and label. Resident decisions read the
current names and labels in their bounded context. Only `hours` settings affect entry.

## Resident ballots

A living voter in [the pack](../../world-pack-sdk/docs/visitor-policy/commons.md) joins the
electorate as `resident:<objectId>`, independently of visitor roles and activity.
Death leaves open electorates unchanged. On world advance, living voters consider settings in pack order. A voter knows
a proposal witnessed at opening, told by a present player with `tell-vote`, or
seen on the posting in the same room. Only current and proposed options are
on the ballot. Each teller has one latest preference, weighted at hearing by
trust plus affection. Equal totals leave the resident undecided.

Sum signed effects times weights. Match work labels, personally owned goods by
archetype, the home in manner, the resident and their lifecycle household.
Compare against the current choice. Only a tie consults heard preferences.
A voter with `proposeAt` can raise the best option when the difference meets
that threshold. The first tied option in pack order wins. A decision stands
for its cooldown or, without one, for one voting period.
When residents can propose, the clock stops at each expiry to reconsider the choice.
The clock records each vote with the words behind it. Talk reads this record
or uses the same comparison for an intended vote.

## Opening hours and the overlay

`commonsVisitorMap(map, commons, personaId, simulationTime, anchor?)` returns the map that moves
read for that persona. Pass it to `decideVisitorAction` and `lookAsVisitor`. Closures govern entry
only: with the persona's `anchor`, neither that space nor, when it is a built room, the space it was
built from is closed to them, so the return exits always lead back.

- A built lot takes the room's name and description and gains its return exit. The space it was
  built from gains the room's exit. The lot's declared `denyEntry` is removed. If entry is `invited`
  and the persona is neither an owner nor admitted, the room has `denyEntry` "<room> is open only to
  those its owners invite." instead.
- A setting's space is closed with the setting's `closedReason` unless `simulationTime` modulo
  `dayLengthMs` falls in `[opensAtMs, closesAtMs)` for the current option.
- Unbuilt lots stay as declared. A persona whose room cleared around them stands on bare ground with
  one exit, `out`, to the entry space. When a new room is built on that lot, whoever stands in it may never
  have come through the space it was built from: if that space refuses them entry or is closed, the return
  exit leads them to the entry space instead. Without a `commons` policy, the input map is returned unchanged.

## On a live world

A joined visitor sends the runtime command `visitor.commons` with `{ schemaVersion: 1, action }`.
`action` is a `CommonsAction` with exactly its declared fields; any other payload is a decode
error. The application decides it under the partition lock from the visitor's anchor, roles and
`state.simulationTime`. An unjoined visitor is refused `not-joined`. A refusal answers the code and
reason above, journals no event and records its authority decision as `policy-denied`. Success
commits a public-scene `visitor.commons` event `{ revision, simulationTime, fact }` and advances
the partition revision by one, followed by any ejection and its ordinary movement events. Every reader that folds visitor physical events (partition replay,
perception, rule replay, forks, branches, scene history) applies the fact with `applyWorldCommonsFact`
and rejects a revision gap or an earlier time.

`visitor.join`, `visitor.move`, the visitor look and the scene feed read `commonsVisitorMap` at
the visitor's anchor. The look lists the made objects in its space as
`made: [{ id, name, description }]` and the open proposals as
`proposals: [{ id, settingId, optionId, yes, no, closesAt, needed, eligible, reason? }]`, and the visitor's own spaces under a lapse rule
as `claims: [{ spaceId, name, lapsesAt, notice? }]`, `notice` from the warning on. [Guests](../../../docs/world-and-play.md#player) use the MCP tool `play_act`
([MCP](../../../docs/protocols/mcp/play/play_act.md)).

## Visitor plots

Visitors also farm open plots: they claim one, water, harvest, clear and
plant it again, fill its can, and let a neighbour, visitor or willing grower, help.
`decideVisitorPlot` decides those actions against the world state, not the commons state; see
[open plots and visitors](../../domain/docs/plots.md#open-plots-and-visitors).

On a live world the plot actions (`plot-claim`, `plot-release`, `plot-allow`, `plot-water`, `plot-harvest`,
`plot-clear`, `plot-plant` and `plot-fill`, each
with exactly its declared fields) ride the same `visitor.commons` command and event. The
application decides them with `decideVisitorPlot` under the world's behavior policy; no commons
policy and no builder or resident role is needed, only a joined visitor. A refusal is journaled as
a commons refusal is. Success commits `{ revision, simulationTime, fact }` with the
`VisitorPlotFact`, and every reader replays it with `applyVisitorPlotFact` on the whole world
state rather than `applyCommonsFact`, at the event's recorded simulation time. A watering,
clearing, planting or release fact's `growth` records `growingMs`,
`wetnessRemainder` and `integratedAt` as decimal strings, as the journal stores no bigints;
replay reads them back as bigints. Guests read their plot with `play_look {plot: {plotId?, since?}}` ([MCP](../../../docs/protocols/mcp/play/play_look.md#plot)),
served by `POST /v1/runtime/visitors/plot`. Only the holder or a helper may read it; otherwise it
answers `not-yours`. Without `plotId`, a persona holding no plot gets `{plot: null, open, growers, offers}`:
each open plot as `{id, name, placeId, free}`, so a guest learns the ids to claim, the trade offers they made or were made, and each grower's
plot whose crop and grower the policy lists and this visitor can tell apart as
`{id, name, placeId, growerId}`, by [public handle](visitor-senses.md). `plot-allow` and `trade-offer` take
that handle, and refuse a grower the visitor has not found. Any visitor standing where a grower's plot
grows reads it by its id (`not-here` elsewhere): `{plot: {id, name, grower, crop}, report}`, reported
since the day began. It lists only a plot
whose crop grows in a space of the installed visitor policy and whose crop, can and basket are its
entities (`discoverableOpenPlots`). Otherwise it returns
`{plot: {id, name, holder, helpers, crop: {id, stage, food, wetness}, water, food, seeds, fallow, claim?: {lapsesAt, tending}}, sources, report: {since, lines}}`.
`sources` lists, as `{id, name, water}`, the declared wells and barrels the visitor sees while in the
plot's space, by [public handle](visitor-senses.md): the `sourceObjectId`s `plot-fill` takes. A
source the visitor has not found, or sees only as one of a group, is not listed, and filling from
it is refused as from a thing that is no source. The report names such a thing neutrally too.
`report.lines` is the [away report](../../simulator/docs/away-report.md) of the plot's events after
`since` (simulation milliseconds; default the claim), a settled trade as its two transfers and who
traded. No name is ever an id: a thing or grower the visitor policy does not list is named
neutrally, the plot's own crop, can and basket as "your plot", "the plot's water" and "the plot's
food", a holder the reader traded from or into as "one of your stores", any other as "a store out
of sight", and a party as "Someone". It reads at most 4,096 events and keeps the last 64 lines.
The answer also carries `offers`: each open trade offer the caller made or was made,
as `{id, from, to, give, want}`, where `from` and `to` are `{id, name}` and `give` and `want` are
`{kind, quantity}`, or `{id, name}` for a whole thing; a grower the visitor cannot tell apart is `{name: "Someone"}`, with its `id` only when the policy does
not list it and the reader named it. It names no holder.

## Visitor trades

A visitor trades anything they hold, and the water and food of their plot; see
[visitor offers](../../domain/docs/trades.md#visitor-offers). The trade actions (`trade-offer
{to, give, giveQuantity?, want, wantQuantity?}`, and `trade-accept`, `trade-decline` and
`trade-withdraw` with `{tradeId}`) ride `visitor.commons` as the plot actions do. The application
decides them with `decideVisitorTrade` under the world's behavior policy, and every reader replays
a recorded `VisitorTradeFact` with `applyVisitorTradeFact` at the event's simulation time.
