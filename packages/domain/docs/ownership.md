# Whose things are

A thing can be a player's, a character's, a household's or nobody's. Residents need a player's leave
even in solo play. Land is held as [claims](claims.md) on places instead.

## Who owns a thing

`ownerOf(state, policy, thingId)` answers with the first of these that says:

1. the thing's own `ownership` record, `{owner, by, since, allows?}`, which an act wrote;
2. the pack's `belongings`, for it or for the amount it was divided from;
3. what it is inside, by the same steps; and what a character has on it or holds is that character's (`kept`).

`owner` is `{kind: "persona", personaId}`, `{kind: "character", objectId}`,
`{kind: "household", householdId}` or null. A [look](../../../docs/protocols/mcp/play/play_act.md#commons-amounts-and-owners)
tells whoever can see a thing whose it is in `owners`, and a character's scene says so in Talk.

## The pack's word

`policy.ownership` of the `clockgrove.world-behavior-policy`, `schemaVersion` 1, every other member
optional:

| Member | Contract |
| --- | --- |
| `belongings` | `{objectId, owner}`, each thing once; a null `owner` keeps it everyone's, never claimed |
| `households` | `{id, members}` of characters, beside the [lifecycle](lifecycle.md)'s own households |
| `open` | the rooms where anyone may do as they like with anyone's things |
| `claims` | a [claim rule](claims.md#the-packs-rule) for things: `standing: "stays"`, tended by `keep` |

To offer players the choice to claim unowned things, set `"ownership": {"schemaVersion": 1}`
inside `policy`. Worlds with [trading](trades.md) or [shops](shops.md) already use ownership
for exchanges and offer claims too. Without any of these sections, neither the play menu nor
suggestions after a refusal propose a claim. This controls suggestions only. Direct attempts
still follow the rules below.

## Consent

Residents need a player's leave to take or harm that player's things. The player
can use `own-allow`, give the thing or ask the resident to take it. The lone player needs no leave
for residents' or households' things. Once two different players have been in any of the world's
[places](../../../docs/protocols/places.md) (`sharedWorld`), the rule applies to everyone.

Taking, giving away, putting in something, leading, feeding from, breaking, tearing, forcing and using
up or trading away what is another's are refused `not-yours`, naming the thing and its owner only as
far as the visitor could know them, unless:

- it is the doer's own, or their household's;
- its owner said yes to them (`allows`, at most `MAX_ALLOWED`);
- it stands in a room the pack holds `open`; or
- it goes back to its owner.

Anyone may mend another's damaged thing without asking its owner. It stays theirs. The usual
consent rules still apply to the tool, the material spent and anything the mend would bring down
or harm. Putting a thing back together spends only the piece added to the one being mended.

Setting a thing down and carrying it through a door are never refused. When a visitor asks a character
to do it, [sends one](../../kernel/docs/orders.md) for the thing or [lifts it with others](people.md#lifts), all
need the owner's yes; when one is the owner, that is the yes.

The other two consent rules hold beside this one. What use does to a thing is on record, and the
world's owner puts it back with `object.restore {objectId}` (`runtime:world-repair`; refused to
characters). Nobody's body is harmed but as its author declared in `visitorUses`; `open` opens no body.

A character leaves another's food, water and wanted things alone (`anothers` among a decision's
exclusions). Commands meet the same rule as `ownership.consent@1`, a `boundary.exchange` export and
each side of a `trade.accept` too. A person's or a service's command acts for their persona, whatever
character it names, and without a persona nobody has said yes to them. Only a character's own proposal
or rule acts for the character; the world's own processes, which act for no one, are not asked.

## How it passes

| Cause (`by`) | When |
| --- | --- |
| `claim` | a visitor claims nobody's thing within reach, held alone or loose |
| `made` | a visitor makes it by a recipe |
| `gift` | someone gives it away, even if unclaimed |
| `trade` | a trade settles or a player receives goods or pay into an unowned pile |
| `release` | its owner gives it up |
| `lapse` | nobody tended the claim in time; the thing is nobody's |

What is inside goes with it where it was the giver's too; what is a third person's stays theirs. A
passing ends every yes the last owner gave.

Even a lone player can claim, release and grant permission in words.
Visitors act by `visitor.commons`: `own-claim`, `own-keep`, `own-release` with `objectId`, and
`own-allow`, `own-disallow` with `to` as well. A character says yes by
`object.allow {actorId, objectId, to, allowed}` (`ownership.owner@1`).

## Records

`ownership.passed {objectId, from, owner, by, term?}`, `ownership.allowed {objectId, owner, to, allowed}`
and `object.restored {objectId}` are world events. Visitors' acts are `visitor.commons` facts
`own-pass`, `own-allow` and `own-keep`, or `passes` of the act that caused them. Shop and stall facts record a new title in `receipt`. Replay
needs no policy. A lapse is `claim.lapsed` with `place: "thing"`. A part divided from a claimed amount
is under the same claim and deadline until it is tended itself.

A witness who can sense a taking or harm learns of it as a [deed](../../kernel/docs/deeds.md) against the
owner; one who cannot, learns nothing. A taking the owner allowed is seen as one, marked `allowed`.

## Side property

An open [game](game-sides.md) gives a side title to its declared things and
people before individual records or pack belongings apply. Its members use them through
their personas under the same consent rules. For the acting visitor, both principal and
membership must match the player using that persona. A member cannot give away the side's title,
and trades its things only with others of the side.
Members may build from held places. Individual claims are barred. The title lasts through a vacancy unless the side dissolves. When it ends,
ordinary ownership applies again. Personal owners can still tend claims with `keep` and
`own-keep`. Broken pieces retain ordinary ownership and trace side title to the original holding.
