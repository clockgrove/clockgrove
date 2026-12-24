# Referee

A player can send `{"kind":"referee","action":"Unlock the gate with the key."}`, in their own
words and in any language.
The text must be 1 to 512 UTF-16 units, nonblank, well formed and free of NUL.
With words alone, the referee gets one closed list of what the player could do where they stand,
in ordinary games, caves and expeditions alike:

- `{kind: "act", act}`: every act the player could name there, before the rules decide it:
  every kind in the [action table](actions.md) that the game has something for, except `referee` itself and
  `say`, `whisper`, a fastening's `word` and a talk's `topic`, whose words are the player's own to
  send. Each names its tool, target, thing, container, person or exit by the public ID that act
  takes. A way out is described by what the player sees of it, its lock included, and never by
  what they have not found. Every way can be forced, whether or not something unseen holds it, and
  a claimer can `allow` damage to what they claimed from wherever they stand.
- `{kind: "examine", sense, objectId?}`: looking closely (`look`), touching, smelling or listening
  to the place, each thing in view or carried, and each person.
- In an ordinary game, discoveries and legal marks as before. The menu also includes objects the
  player has discovered, even by touch in the dark, while they remain within reach.

The menu's `scene` names the place, things and people the offers name. Supply `toolId` or
`targetId` to ask only about marks with that tool or target, or both to specify the pair; then an
empty menu refuses `no-effect` without a model call. Private games exclude destruction, killing
and uses or strikes that require confirmation, as marks and as acts. Gifts go to other visitors
here, talk to inhabitants, and at the entry a thing another visitor holds can be recalled by
name; said and whispered words are never chosen for the player.

The model picks one label of that list, or `none`. It sees the player's text only as data inside
the decision's state, and the runtime maps its label back to the offer; a label outside the list
refuses `referee-unavailable`. Rules then decide what happens: an `act` is played exactly as the
player naming it would play it, so it changes the world only as that act would, a guard refuses it
in the author's own words, and the journal records that named act. An `examine` answers what that
sense tells, as `{"kind":"examine"}` does. `none` refuses `no-effect` with "Nothing you can do here
matches that. Try one of the actions look lists." A refusal of any kind takes no [turn](../../world-and-play.md#words-with-no-special-meaning); an accepted
act takes one, as the named act does, and a mark or discovery takes one even when nothing changed.
The answer carries `ruling: {changed, reason, act?, examined?, mark?, toolId?, targetId?,
disclosure}`: an act's ruling names the `act` played; an examination's `examined` names its
`sense` and `objectId` (none for the place), and its `reason` is what the sense told. A chosen
`talk` asks the character as the named talk does, in caves and expeditions too. Long descriptions
are shortened, then left out, in the model's decision until it fits, then what each kind of act
does is said once and ids go by short references; no act it lists is left out. A place so full that ids and names
alone are too many refuses `referee-unavailable` with no model call and no turn. An inferred
mark records both public IDs. The `disclosure` is `{voiceMode: "interpreted", text: "AI decision"}`.
The journal entry and `/why?event=N` show the named act, or for a mark or discovery the original
action and its ruling. Undo, replay and copies reuse what was recorded without a model.

For local play, `world dev --referee-script rulings.json` or `runLocalWorld` with
`refereeScript` uses a record keyed by exact action text, for example
`{"Unlock the gate with the key.":{"kind":"act","act":{"kind":"move","exit":"stairs"}}}` or
`{"Scratch the desk with the hammer.":{"kind":"mark","grade":1,"toolId":"beacon.hammer","targetId":"beacon.desk"}}`.
An entry may instead be a list of rulings, answered in order for that text, its last repeating.
The script takes precedence over the gateway and needs no key. A missing entry or a
choice outside the current menu refuses `referee-unavailable` without spending a turn.
Without a script, the local world asks the model (alias `private.referee`) only with a gateway key
(`VERCEL_AI_GATEWAY_API_KEY`) and `--spend-cap`, shared with cave choices. Without them, the action
is refused `referee-off`. The hosted Worker's referee is described under [Hosted](hosted.md). A
spent cap refuses `referee-budget` and a failed or invalid decision `referee-unavailable`. Named
actions work whatever the referee answers. If the game moved while the model decided, the request
returns 409 `game-changed` and the ruling is discarded. Once someone joined, only a move that
changes what the referee was asked does so; one that makes the action impossible refuses it as
any act is refused, naming the change. An `actionId` already committed or
still awaiting its ruling returns 409 `duplicate-action` before any model call.
A player reads these three codes in plain words that point back to look's actions (for
`referee-off`, "Free-form words are switched off in this world. Named actions still work;
try one of the actions look lists."; for `referee-budget`, "This world has spent what it allows
for free-form words for now."); the inspecting owner's why and journal, receipts and call records keep the real reason.

[word-budget]: # (888)
