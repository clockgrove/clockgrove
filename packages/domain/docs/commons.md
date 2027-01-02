# Visitor commons

[Visitors](../../../docs/world-and-play.md#player) claim spaces, build rooms on vacant lots, make objects from finite materials and vote on
settings. Each change is a *fact*; `applyCommonsFact` applies one fact to `WorldState.commons`.
The pack declares the limits as `CommonsPolicy` (the `commons` field of the visitor policy); the
kernel decides whether a fact may happen, so applying a fact needs no policy.

## State

`WorldState.commons` is an optional `CommonsState`, created at birth for worlds with settings and on the first fact elsewhere. Lists are sorted
by their key in plain UTF-16 order, and persona lists are sorted and distinct.

| Field | Contract |
| --- | --- |
| `owners` | `{spaceId, personaIds, excluded?}` by `spaceId`; `personaIds` nonempty, at most `COMMONS_MAX_OWNERS` (8) |
| `rooms` | `{spaceId (the lot), fromSpaceId, exit, returnExit, name, description, descriptionBy?, entry: "open" \| "invited", admitted}` by `spaceId`; at most `COMMONS_MAX_ADMITTED` (32) admitted |
| `consumed` | material totals `{material, quantity}` by `material`; quantities positive; exactly the sum of the objects' `consumed` |
| `objects` | `{objectId ("made-<n>"), recipeId, makerId, spaceId, name, description, descriptionBy?, consumed}` by `objectId`; `consumed` nonempty |
| `settings` | `{settingId, optionId}` by `settingId`; the initial option until a vote changes it |
| `proposals` | open `{proposalId ("proposal-<n>"), settingId, optionId, proposerId, electorate, needed, closesAt, cooldownMs, yes, no}` by `proposalId` |
| `cooldowns` | latest decision expiry per setting as `{settingId, until}` in decimal world milliseconds |
| `made`, `proposed` | nonnegative safe integers: objects made and proposals raised so far |
| `cleared` | lots a room has cleared from, sorted; absent until the first |

`validateCommonsState(value, path)` checks this shape (exact keys, nonempty ids, sorted distinct
lists) and throws `DomainValidationError` at `path...`; `validateWorldState` calls it at
`state.commons`.

A recipe may set `limit: {units, durationMs}`, both positive safe integers. Each finished
object charges its maker in the make fact, with `renewsAt` in world milliseconds.
`recipeAllowance` counts those objects per maker and recipe in fixed intervals starting
at time zero. At the exact boundary the full allowance returns. Materials stay spent.
Recipes without a limit have no personal allowance or renewal.

## Facts

`CommonsFact` is discriminated by `action`. Every fact carries the acting `personaId`.
For `build`, `describe` and `name`, the application records the writer's principal as
`descriptionBy` so later readers can mute the writer even after ownership changes.
The recipe supplies the original description of a made object.

A built room has only one entrance. When a change of holders, including a lapse,
leaves a room standing with different holders from its parent, exclusions on the
parent and every place leading to it in the building are lifted. The same passage
rule applies when building a room or lifting a restriction.

| Action | Effect |
| --- | --- |
| `claim {spaceId}` | adds the owner entry `{spaceId, [personaId]}` |
| `keep {spaceId}` | changes nothing here; it tends the owner's claim |
| `release {spaceId, standing}` | removes the owner; with the last one the claim ends, and `clears` removes a built room, moves its objects to `fromSpaceId` and lists the lot in `cleared`, while `stays` opens it to everyone |
| `build {spaceId, fromSpaceId, exit, returnExit, name, description}` | adds the room (`entry: "open"`, nobody admitted) and its owner entry |
| `describe {spaceId, name, description}` | replaces the room's name and description |
| `share {spaceId, sharedWith}` | adds `sharedWith` to the space's owners and lifts any exclusion of them |
| `exclude` / `unexclude {spaceId, targetId}` | adds or removes the target persona in the claim's `excluded` list, omitted when empty. The final release or lapse removes the whole claim |
| `access {spaceId, entry, admitted}` | replaces the room's entry and admitted list |
| `make {objectId, recipeId, madeAt?, spaceId, name, description, consumed}` | increments `made`, adds the object with the maker and adds `consumed` to the totals |
| `name {objectId, name, description}` | replaces the object's name and description |
| `propose {proposalId, settingId, optionId, at, electorate, needed, closesAt, cooldownMs}` | increments `proposed` and counts the proposer as yes and settles a certain result immediately |
| `vote {proposalId, at, choice, outcome, settingId, optionId}` | `open` adds the voter to `yes` or `no`; `passed` removes the proposal and sets the setting; `failed` removes it |

`applyCommonsFact(commons, fact)` is pure: it starts from the empty state when `commons` is
undefined and returns a new deep-frozen state in canonical order. A fact that opens or tends a claim
may add `term`, and a `build` that also tends its `fromSpaceId` adds `tends: true`;
`applyWorldCommonsFact(state, fact)` applies both to the world's [claims](claims.md).

### Resident knowledge

When residents vote, a proposal keeps sorted resident object ids in `witnesses`.
A `tell-vote` fact carries the player persona, resident id, open proposal id,
preferred option id and weight. It replaces that pair’s entry in `messages`.
Closing removes both lists. `decided` retains one expiry per setting for
resident challenges, including decisions with no player cooldown.

A `time.advanced` payload may include ordered resident `ballots` at its
simulation time. Apply these propose and vote facts after closing expired
proposals. Each stores its `answer` in `answers`, replacing the previous
answer for that persona and setting. Replay needs no relationships or policy.

## Refusal

`applyCommonsFact` throws `DomainValidationError` at `fact...` when the fact cannot apply: a claim
or build on an owned space, a build on a lot that already has a room, an unknown room, object or
proposal, a share with someone who already owns the space, an object id other than
`made-<made+1>`, a proposal id other than `proposal-<proposed+1>`, a vote whose setting or option
differs from the proposal, or a second vote by the same persona. A result that would break the
state's shape (an empty id, an unsorted `admitted` or `consumed`) is refused at `commons...`.
