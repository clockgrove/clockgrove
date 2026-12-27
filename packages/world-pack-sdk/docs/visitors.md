# Visitor policy

A pack may include one policy resource of type `clockgrove.visitor-policy` with `schemaVersion`
1. The author chooses which places and descriptions visitors can see.

- `spaces` lists records with `id`, `name`, `description`, `exits` and optional `denyEntry`.
  Each exit has a local `name` and a `to` ID in this list. Names match exactly and must be
  unique within the space. A return journey needs its own exit.
- For a living visitor, an exit can require a listed thing. For example,
  `"requires": {"entityId":"beacon.key","state":"held","reason":"Bring the key."}`
  checks that the moving visitor holds the key. Use `burning` for a light the visitor
  holds lit, or `opened` for a target already opened here. Only this direction is checked.
- `entrySpaceId` names a listed space open to visitors. A space with a `denyEntry` message
  remains visible as a destination, but visitors cannot enter it. Write the reason for them.
- `entities` lists public `id`, `name` and `description` records. Use current world placement
  to determine which described actors are present.
- Each space and entity may say how its name reads in a sentence. Add `"proper": true` when
  the name reads as is, with no article. Add `"article"` with the article a sentence puts
  before the name, such as `"a"` or `"some"` for some water. Never declare both. A name that
  declares neither carries nothing extra. Private-game answers carry the declaration next to
  the name.
- An entity that is a character may say `unavailable`, at most 500 characters: its own words when it
  cannot answer a [guest](../../../docs/protocols/guest-talk.md), for instance past the
  owner's budget. Without one it says "I can't talk just now."
- Optional `opening` is a premise of one or two sentences, at most 512 characters (the scene
  protocol's limit on spoken text). Each player sees it verbatim before their first look in a town or private world and can reread it with `play_recap`.
- Optional `maximumPlayers`, an integer from 1 to 1024, limits how many visitors have a place in the
  world at once. While it is full, a new visitor's join is refused until someone
  [leaves](../../../docs/protocols/visitor-anchors.md#leaving). Absent, any number may join.

A character whose name is proper:

```json
{ "id": "beacon.keeper", "name": "Marta", "proper": true, "description": "The keeper." }
```

A thing whose name takes an article:

```json
{ "id": "beacon.lantern", "name": "lantern", "article": "a", "description": "A brass lantern." }
```

Optional `presentation` carries a nonblank narrator direction in `voice` and an array of
permitted media in `media`. Include `text` and optionally `image` or `audio`. These declarations
travel with the built policy and grant no permission to spend or publish.

Optional `allowedMedia` lists the media kinds the world allows visitors, each at most once:
`picture`, `ambient_sound`, `voice`, `comic_strip`, `gazette` and `video`. Absent, the world allows
none.

```json
"allowedMedia": ["picture", "ambient_sound"]
```

The list grants nothing by itself. A game grants kinds per visitor through its token, `guestMedia`
grants them to [guests](#guests-in-the-shared-space), and a grant never widens the list ([settings](../../../docs/protocols/settings.md)).

All other strings are nonempty and trimmed. IDs are unique within each list and must identify exactly
one manifest space or actor respectively, including across versions. Pack validation refuses
ambiguous references and invalid routes with `INVALID_POLICY`, and a second policy with
`DUPLICATE_POLICY`. Read a decoded installed resource with `parseVisitorPolicy`.

## Bringing photographs and recordings

Optional `bringing` says what visitors may bring into the world. Absent, they bring nothing and
the world behaves as before. `level` is required: `off` brings nothing, `words` describes the file
and then deletes it, and `full` keeps it. `search` is `room` (the default) or `world`, and sets how
far a search reaches.

`photograph` and `recording` each name what the file becomes here (`becomes`, at most 80
characters), whether it `needsLight` (photograph) or `needsPlayer` (recording), how many one visitor
may bring (`perVisitor`) and how many the world takes in all (`worldTotal`). Both counts are
positive integers and `perVisitor` is at most `worldTotal`. Neither kind is the default. With
`needsPlayer`, name at least one [medium's `playerId`](#found-media): any such thing plays a brought
recording, and in a world without one nothing does.

Optional `filters` turns on `violence`, `hate` and `badLanguage` with an editable list of `words`,
each listed once ignoring case. All are off by default. They add to the fixed checks
`sexual_minors` and `personal_details`, which always run and cannot be named, turned off or
replaced. The world signs them into each request that passes a file to the media desk, so the word list takes
at most 2,048 bytes as JSON: room for it in the desk's 4,096-character token. The deployment can only lower the
level and the counts
([Settings](../../../docs/protocols/settings.md)).

Pack validation refuses with `INVALID_POLICY`, naming the field, a `level` of `off` with a kind or a
filter, a `words` or `full` level with neither kind, and a key of the other kind, such as
`needsPlayer` on a photograph.

```json
{
  "bringing": {
    "level": "full",
    "search": "world",
    "photograph": { "becomes": "a print", "needsLight": true, "perVisitor": 3, "worldTotal": 40 },
    "recording": { "becomes": "a cassette", "needsPlayer": true, "perVisitor": 1, "worldTotal": 12 },
    "filters": { "violence": true, "hate": true, "badLanguage": { "words": ["blast", "drat"] } }
  }
}
```

## Guests in the shared space

Set `privateGuests: true` alone to let [guests](../../../docs/protocols/mcp/guest-play.md) start
private worlds and invite friends while the town stays closed. Set `sharedGuests: true` to open the town.
By default `privateGuests` follows `sharedGuests`, so an open town offers both unless you set
`privateGuests: false`. With neither flag guests cannot enter living worlds.

Set `livingOnly: true` to refuse starts through the old private-game engine. Players use `play_start` for a private world. This setting grants no access.

Optional `guestMedia` grants guests distinct kinds within `allowedMedia`, charged to the owner's budget.
It applies to [private games](../../../docs/protocols/private-games/media.md) even without `sharedGuests`.
Without `guestMedia`, guests get words alone.

```json
"guestMedia": ["ambient_sound", "voice"]
```

## Narrator

The optional `narrator` field gives clients presentation directions. For example,

```json
{
  "defaultId": "quiet",
  "voices": [
    { "id": "quiet", "style": "Measured, with short pauses.", "speechVoice": "alto" },
    { "id": "plain", "style": "Use brief, direct sentences." }
  ]
}
```

Offer 1–16 voices with unique IDs and name one in `defaultId`. To keep menus compact,
`style` has at most 240 UTF-16 code units. IDs and optional `speechVoice` keys have at
most 64 each. The speech key is a hint for a client's speech renderer. All strings
must be nonempty and trimmed. Extra fields are refused.

Read `parseVisitorPolicy(resource).narrator` or decode a supplied declaration with
`decodeNarrator` from `@clockgrove/client`. Keep each player's preferred ID locally.
The client SDK's `selectNarratorVoice(narrator, preferredId)` returns the offered voice,
the default for a missing or unknown preference, or `undefined` without a declaration.
Treat style as untrusted text. Draw facts solely from the player's reports and never
use the declaration to supply events, commands, observations or rules.

## Gazette

The optional `gazette` field names the world's paper (`name`, at most 80 characters)
and gives it a masthead line (`masthead`, at most 200 characters). Both must be
nonblank, and extra fields are refused. Guests read the edition through the `gazette`
tool on the world's `/mcp` ([gazette protocol](../../../docs/protocols/gazette.md)).
Without the field, the edition uses a plain default built from the world's name.

## Notebook

Private worlds give each player a [notebook](../../../docs/protocols/notebook.md) that the world fills in
with what they perceived and who told them what. Set `notebook: false` to turn it off. Towns give players one only with `notebook: true`.

## Act lengths and what rouses a player

These matter in a world whose time moves with play
([time that moves with play](../../../docs/protocols/time-with-play.md)), and nowhere else.

```json
{
  "actLengths": { "plot-water": 120000, "move": 30000 },
  "rousing": [
    {
      "event": "weather.changed",
      "text": "Rain wakes you.",
      "when": { "rainIntensity": 10000 }
    }
  ]
}
```

`actLengths` changes how long a kind of act takes, in milliseconds of the world's time, from 0 to a
day. A kind it leaves out keeps the engine's length. `rousing` lists up to 64 marks: the event that
ends a player's wait early, and what they are told. `when` narrows a mark to events whose payload
holds those values. An act or an event the engine doesn't have is refused, and so is a length for talk,
[orders](../../kernel/docs/orders.md), sounds, showing, passing a [private piece](#holdings), listening, touching, looking closely, a game's acts or [taking an act back](../../../docs/protocols/undo.md), which never take time.
`play` is the length of playing a thing's media: a private piece is played in no time.

### Stepping out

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

## Darkness and discovery

Set `dark: true` on a space to block sight without a burning light. Its optional
`lights` list names distinct other spaces reached by outgoing exits. A light burning
here also illuminates those neighbours, with no further spread. Mark an exit
`lit: true` to allow travel in darkness even before a visitor learns the passage.
Unique reciprocal exits pair automatically. For parallel passages, set `reverse`
on either exit to the return exit's name. Each exit can have only one partner.

Set `light: true` on an entity to make it a light source. Set `discoverBy` to
`listen` or `touch` to withhold an individual identity until that visitor finds it.
In a shared game, a hidden thing a visitor carried out of the room it was hidden in is seen
in the light by everyone, by its name, even when it has a `group`. Back in that room, or in the
dark, it stays hidden from those who have not found it. Taking it, or being given it, in the
light outside that room finds it. A recall at the entry never
names, finds or moves a hidden thing for a visitor who has not found it. It does call back a thing
whose last carrier has left, so neither the light nor the find leaves the game with them
([private games](../../simulator/docs/private-game.md)).
Give indistinguishable members the same collective `group` name, such as "stones".
In light, the group shows once, with its first member's description. Requests for one member receive a collective answer. Policies using either
feature reserve the prefixes `visitor-object-` and `visitor-group-` in entity IDs,
names and group names for generated handles. Keep private details out of public prose.

Each `standingSounds` entry has a unique `id`, a `radius` (nonnegative safe integer
counting outgoing exits through accessible spaces), and three visitor texts,
`description`, `stopped` and `returned`. Give exactly one listed source, a fixed
`spaceId` or an `entityId` that moves with the object, including when carried or
placed inside a container.

Set `silentWhenLit: true` to silence a sound whenever the source room is lit,
including by daylight or light from a neighbour. The optional `silentWhenBurningIn`
list names distinct visitor spaces. A burning light in any listed space also
silences the sound.

Use `fromByExit` to map exit names to phrases, for example
`{"north":"from the north","down":"from below"}`. A distant listener hears
the description followed by a space and the phrase for the first exit on a
shortest route toward the source. Exit order breaks ties. Without a matching
phrase or route, listeners hear the description alone.

## Conditions on state changes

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
from `listen`, `touch`, `strike`, `pry`, `open`, `consume` and `referee`. A referee
blow counts as `strike`. Conditions preserve existing object permissions.
The `found` state belongs to the individual visitor and requires `discoverBy`.
Omitting `actions` uses that sense for discovery. An explicit list can allow
either sense or permit the referee to discover the object with `referee`.

## Object use

An entity can list `toolUses` for actions it can perform as a tool and `targetUses`
for actions it can receive. Each omitted list grants no affordance in that role.
The target's `visitorUses` explicitly permits visitors to perform a subset of
its `targetUses`. Omit it to deny all visitor use, regardless of mobility rights.

Each supplied list must be a nonempty array of distinct strings chosen from
`strike`, `open`, `pry` and `consume`. Invalid declarations fail with `INVALID_POLICY`.
For example, a hammer with `"toolUses": ["strike", "pry"]` can match a desk with
`"targetUses": ["strike", "pry"]` and `"visitorUses": ["strike"]` for a visitor
strike. The desk still denies prying.

Set `"irreversible": true` on a target to require confirmation for all its
uses, or list a subset of `targetUses` in `irreversibleUses` (for example,
`["consume"]`). Neither grants a use. The referee treats a mark as a strike.
Destruction always requires confirmation. A lethal strike also requires an
irreversible strike target with a living lifecycle entry.

In an ordinary private game, a use that marks or breaks a thing is damage
([breakage](../../simulator/docs/breakage.md)). A stronger mark counts too: it
needs a claimer's yes and is on record. A thing with `mass` and `material` facts
that a use breaks leaves pieces, like a blow. A thing without them stays broken
in place and can still be put back.

## Found media

An entity can hold a found recording, photograph or film in an optional `media`
record. A recording is `{"kind":"recording","transcript":...}`; a photograph or
film is `{"kind":"photograph","description":...}` or `{"kind":"film",...}` with a
`description`. A recording refuses `description` and a picture or film refuses
`transcript`. The text is written in the pack, nonempty and at most 4000 UTF-16
units, so a short caption and the text fit one 4096-unit perception description.

Optional `assetId` names the author's file. The engine holds no media files: it
checks only that the id has identity form and does not require it in `assets`.
Optional `file`, with an `assetId`, is the path of that file inside the pack's own
`media/` directory. The build refuses one the pack doesn't carry, reaches through a
symbolic link, or whose bytes are of the wrong kind, naming the thing and the file:

| Kind | Formats | At most |
| --- | --- | --- |
| `photograph` | JPEG, PNG, WebP | 3,750,000 bytes, what a guest tool's answer can hold |
| `recording` | M4A, MP3, WAV | the same |
| `film` | MP4 with a picture track; one with sound alone is a `recording` | 25 MiB |

Things that share an `assetId` name the same file. The world's deploy gives the files
to its [media desk](../../../docs/protocols/media-desk.md#opening-it), from which only a player who has
played or viewed the thing gets one. It is sent exactly as given, so remove any
metadata, such as where a photo was taken, before you add it. A built artifact holds
nothing of the file, not even a hash. It does hold this policy, so keep it to yourself.
A [published web page](../../simulator/docs/cli.md#published-copies) leaves out the file's name,
its `assetId` and its words.
Optional `playerId` names another entity that must be in reach and working to
play the media. Optional `"needsLight": true` requires light to view it. Other
fields and invalid values fail with `INVALID_POLICY`; a malformed asset id fails
with `INVALID_IDENTITY`.

A visitor plays, views or watches the media with the `visitor.play` command (see
`docs/protocols/visitor-anchors.md`), and its text reaches the perception feed.
With no asset id, a client may make the media live from the text, the object's
current state and the world's reference media; with one, it plays the author's file,
its own copy by the id or the one the world opens.

```json
{"id":"cave.cassette","name":"cassette","article":"a","description":"A cassette with a cracked case.","media":{"kind":"recording","transcript":"Day nine. The river took the lower passage.","assetId":"cave.cassette-tape","playerId":"cave.walkman"}}
```

## Event descriptions

Optional `eventPhrasing` lists records with a unique event `type` and plain English `text`.
For example, `{"type":"containment.removed","text":"{actor} drops {target} in {space}."}`
uses the public names above. Use `{actorDescription}`, `{targetDescription}` and
`{spaceDescription}` for the corresponding short descriptions. Other fields and unmatched
braces are invalid. Substitution happens once, so braces in a name remain literal.

Pass the final detail level after privacy checks to `describePerception(policy, event)`.
Reduced descriptions depend only on the modality. At full detail, missing public names
use neutral words. Without a matching phrase the description gives the event type and
participants. To bound repeated substitutions, a caption longer than 4096 UTF-16 code
units falls back to that generic description. If both names cannot fit, keep the
actor’s name if possible, otherwise the target’s, using neutral words for oversized
names. If the type leaves too little room for even neutral words, replace it with
“An event” and apply the same name choices again.

## Carrying

`carrying: true` opts the world into [carrying](../../kernel/docs/carrying.md): what a body
holds depends on its hands, its strength and each thing's mass and size, read from the pack's
[plain facts](facts.md). Omit it and visitors carry as before. Any other value refuses with
`INVALID_POLICY` at `.carrying`.

An exit may add `way: {width?, bears?, climb?, high?, steady?, minutes?}`:

- `width` is `tight`, `ordinary` (the default) or `wide`.
- `bears` is the positive integer grams the way takes.
- `climb: true` marks a way that must be climbed.
- `high: true` marks a way out of one person's reach. It takes a leg up from someone there.
- `steady: true` marks a way that will not hold still for one person, such as a loose ladder.
  Someone must steady it.
- `minutes` is how many world minutes, 1 to 10,080, the way takes a character sent through it with an
  [order](../../kernel/docs/orders.md); five when omitted. A player's own move is unchanged.

`high` and `steady` apply in any shared game ([together](../../kernel/docs/together.md)),
whether or not it carries. The space a `high` or `steady` way leaves must have another way out,
and the space it reaches a way back, that one person can take alone, so a friend leaving strands
nobody. That way out must lead to a space without `denyEntry`. Validation refuses a pack
without one with `INVALID_POLICY` at the exit's `way`.

A heavily laden visitor cannot climb or squeeze through a tight way. A cart needs a wide way
and firm footing.

## Object mobility

An optional `mobility` record has three lists.

- `archetypes` names unique, unambiguous manifest archetypes by `id`. Their `mobility`
  ceiling is `anchored`, `space` or `world`. Omitted archetypes are anchored. An optional
  `container: {open: true}` marks an openable container and its initial state. Capacity
  belongs to the physical Containment component.
- `acceptsGifts` lists unique public entity IDs that opt in to receiving gifts.
  The recipient must still be a present character. Its [`manner`](#manner) may narrow what it takes.
- `bindings` contains exactly one world default and at most one binding per other target.
  Each binding has `policyId`, `policyVersion` (both strings), `scopeType`, `scopeId` and
  `rules`. The world target is the pack ID. Space, object and archetype targets name
  listed spaces, entities and mobility archetypes. Role and persona IDs come from the
  installed world's membership system.

Rules may specify `pickup`, `drop`, `give`, `moveWithinSpace`, `crossSpace`,
`placeInContainer` and `removeFromContainer`. Each value is `inherit` (also the meaning
of omission), `allow` or `deny`. Restrictions narrow the world default. An allow cannot
override a denial or the archetype ceiling. These bindings confer no object-use permission.

## Manner

An entity that is a character may have a `manner`: how it answers visitors
([characters](../../kernel/docs/characters.md)). Each list is optional, with unique members.

- `wants`: the only things it takes as gifts. Without it, a character in `acceptsGifts` takes any.
- `keeps`: things it never gives up when asked.
- `heeds`: the acts it does when asked, of `go`, `take`, `drop`, `give`, `use`, `teach`, `lift`, `leg-up`, `steady` and `hold`. Without it, it
  declines them all. A resident who heeds `hold` can hold a steady way open.
- `declines: {help, line}` gives a resident's own refusal. The nonempty list `help` names
  kinds of help from `lift`, `leg-up`, `steady` and `hold`. This answer takes priority over `heeds`.

`wants` and `keeps` name listed entities or mobility archetypes.

## Commons

An optional `commons` record lets guests share a world. Builders claim spaces and
build rooms on empty lots. Residents make objects from shared materials and vote
on shared settings. Omit the record and nothing changes. Every field but `claims` is required.

- `builderRoles` lists one or more distinct roles. Builders may claim, build,
  describe, share and set access.
- `residentRoles` lists one or more distinct roles. Residents may make and name
  objects, raise proposals and vote.
- `claims`, optional, is `{standing, lapse?}` ([claims](../../domain/docs/claims.md)): `stays` or
  `clears` for a room given up, and when an untended claim lapses. Its `tending` acts are `access`,
  `build`, `describe`, `keep`, `make` and `share`.
- `claimable` lists distinct visitor spaces a builder may claim. It may be empty.
- `lots` lists one or more distinct visitor spaces held empty for building. A lot
  needs a `denyEntry`, has no exits, and no listed space has an exit to it. A
  space cannot be both claimable and a lot.
- `materials` lists the world's supply. Each has a distinct `id`, a `name` and a
  positive integer `quantity`.
- `recipes` lists what residents can make. Each has a distinct `id`, a `name`, a
  `description` and one or more `inputs`. Each input names a declared `material`
  once, with a positive integer `quantity`.
- `settings` lists shared hours that residents vote on. Each has a distinct `id`,
  a `name` and a `spaceId`, a listed space that is neither a lot nor the entry space. `dayLengthMs` is
  the length of a day in milliseconds, a positive integer. `options` lists one or
  more choices, each with a distinct `id`, a `label`, `opensAtMs` and
  `closesAtMs`. A choice opens before it closes, within the day. `initial` names
  the option in force at the start. `closedReason` is what a guest hears when
  the space is closed.
- `quorum` is the number of votes that decides a proposal. It is an integer of
  at least 2.

```json
{
  "builderRoles": ["mason"],
  "residentRoles": ["neighbor"],
  "claimable": ["reedmoor.green"],
  "lots": ["reedmoor.empty-plot"],
  "materials": [{ "id": "willow", "name": "willow withies", "quantity": 40 }],
  "recipes": [
    {
      "id": "basket",
      "name": "basket",
      "description": "A round basket of woven willow.",
      "inputs": [{ "material": "willow", "quantity": 4 }]
    }
  ],
  "settings": [
    {
      "id": "bathhouse-hours",
      "name": "bathhouse hours",
      "spaceId": "reedmoor.bathhouse",
      "dayLengthMs": 86400000,
      "options": [
        { "id": "mornings", "label": "mornings", "opensAtMs": 21600000, "closesAtMs": 43200000 },
        { "id": "all-day", "label": "all day", "opensAtMs": 0, "closesAtMs": 86400000 }
      ],
      "initial": "mornings",
      "closedReason": "The bathhouse door is latched until its hours come round."
    }
  ],
  "quorum": 3
}
```

## Games

For a play or either clock, shared guests, a living-only policy or a policy with `games`, declare wins in
`games[].endings` and points in `games[].score.points`. A win or points supplied only
in `game` fail validation. The author command `pack validate` checks this even on
packs without a declared living mode (`requireLivingObjectives`). Living fire and harm
settings remain available.

An optional `games` list declares up to 16 [games](../../domain/docs/games.md). Omit it and the world has none.

- `id`, `name` and `about` say what it is.
- `players` is `{min, max, roles?, guests?}`, at most 16. Any one listed role qualifies.
  By default a guest must qualify. Town and private guests have both `world-member` and `world-guest`.
  For signed-in members use `"guests": false, "roles": ["world-member"]`. This excludes guests
  even though they share that role. For owner-assigned roles list those instead. With `guests: false`,
  roles are required and cannot include `world-guest`.
- `start` is `{on: "world"}`, `{on: "players"}` or `{on: "event", type, thing?}`, a journaled event type and
  a listed entity its payload must refer to; an event that refers to none, such as `weather.changed`, takes
  no `thing`. An event cannot be limited by `roles`.
- `atOnce` is how many may run at the same time, 1 to 8, by default 1. One that starts with the world runs once.
- `space` is where it is played: an event takes in the visitors there, and an ending is heard there.
- `score` is `{name, points?, carry?, maximum?, shared?, ranks?}`. Each of `points` is `{id, worth, when, undo?, says?}` and is earned once per
  player; `"undo": "kept"` keeps it with a player who [takes back](../../../docs/protocols/undo.md) the act that earned it. `carry` is `{points}` or `{games}`: when a score kept across games is complete.
  Give a nonzero integer `worth` (negative for a loss) and the words to tell that player in `says` (default `id`).
  Set `maximum` to show a personal maximum and `shared: true` to also show the sum across players.
  Give up to 32 `ranks` of `{score, title}` with distinct nonnegative thresholds. Only the highest reached title is shown.
- Set `hintCosts` on the game, for example `{"pointer": 1, "answer": 3}`.
  Each level costs zero to 1,000,000 points (default zero). Only
  `allowNegativeHintScore: true` lets a hint take the score below zero.
  [Buying help](../../domain/docs/game-hints.md) survives undo.
- `hints` lists 1 to 32 of `{point?, nudge, pointer, answer}`, in the order to give them: help a player asks for,
  each level saying more. One with a `point` is passed over once the player has earned it.
  Give the game a plain `hintFallback` for hints the referee cannot clear and a `noHints` sentence
  for when there is no hint. These optional replies must reveal nothing, even to a newcomer.
- `endings` lists 1 to 16 of `{id, name, how, says, when, result, who?, others?, points?, world?, carryover?}`. `how` tells
  players beforehand what would end it, and `says` is what is heard. `result` and `others` are `win`, `loss` or
  `neither`, for the players `when` holds for and for the rest. `who` is `any` (the default) or `all`.
  `world` is `goes-on` (the default) or `stops`, which only a private world obeys.
- `carryover` on a named ending declares an optional inscription for later private worlds in the
  same town from the same pack build. For example, `{kind: "writing", space: "gate", maxLength: 80, keep: 3}`
  designates the listed visitor space `gate` for the three most recent writings from this ending.
  All four fields are required. Only `writing` is supported. Set `maxLength` to 1–280 Unicode code
  points and `keep` to 1–5, within the [writing limits](../../../docs/protocols/media-desk.md).
  The declaration alone publishes nothing. A game can contribute one player's voluntary writing.
- `tests` lists the game's [tests of skill](#tests-of-skill-in-a-game), at most 32.
- `givingUp` and `agreeing` are optional `{name, says, result?, others?, world?}` for the endings every game has.

A condition, at most 128 in a game, is one of:

| `is` | Fields | Holds when |
| --- | --- | --- |
| `thing-in` | `thing`, `space` | the thing is in the space |
| `thing-inside` | `thing`, `container` | it is in the container, however deep |
| `thing-state` | `thing`, `state` | it is `broken`, `opened`, `consumed`, `burning` (a lit lamp) or `gone` |
| `amount` | `thing`, `atLeast?`, `atMost?` | it holds that much |
| `player-in` | `space` | the player is there |
| `player-holds` | `thing` | the player has it in hand |
| `player-holds-piece` | `piece` | the player holds that [piece](#holdings) unseen |
| `score` | `atLeast` | the player has that score in this game |
| `elapsed` | `ms` | the game, or for one that starts with the world the world, has run that long in world time |
| `chosen` | `phase`, `option?`, `who?` | that [sealed round](../../domain/docs/sealed-rounds.md) last chose this option; with `who: "another"`, that another player won it |
| `tried` | `test`, `result` | the player's client claimed that result for the act just done; only for `points` |
| `all`, `any` | `of`, a list | every one, or some one, holds |
| `not` | `of`, one | it does not hold |

### Tests of skill in a game

Each of `tests` is `{id, act, does, good, fair, poor}`, as in a single-player game's
[tests of skill](#tests-of-skill), and each result is `{happens, words}`: that is all
[a claim](../../domain/docs/game-tests.md) can cause, with the points that name it as `tried`.

- `act` is one of `moved`, `pickup`, `drop`, `put`, `use` and `sensed`, with the fields listed below, and no two
  tests cover the same act.
- The game must start `{on: "players"}`, and its score has no `carry`.
- `fair` must let the act happen, and no ending may name `tried` or wait for a score only claims reach, so a
  player whose client runs no test can finish.

## Holdings

An optional `holdings` list declares up to 16 sets of [private holdings](../../domain/docs/private-holdings.md):
pieces that only their holder and the rules know. Each is `{id, stream, pieces, deal, outside, game?, crossing?}`.

- `stream`, `pieces`, `deal` and `outside` are as in a [private game's holdings](#private-game-holdings).
  No two pieces of the policy share an `id`.
- `game` names one of `games`, whose players are dealt a hand each time it is played. Without it, every
  visitor is dealt one on joining the world.
- In a living world, `crossing` declares what should happen to this hand when its holder goes to
  another [place](../../../docs/protocols/places.md). Choose `"keep"` to set it aside here for
  their return, `"return"` to hand it back to the deck (the default), or `"carry"` to take it with them.
  This choice is independent of what others can see through `outside`.

```json
{
  "id": "roles",
  "stream": "cards",
  "pieces": [
    { "id": "wolf", "name": "Wolf" },
    { "id": "miller", "name": "Miller" }
  ],
  "deal": 1,
  "outside": "nothing",
  "game": "moot"
}
```

### Table piles and move rules

A game holding can include `piles`, for example `[{id: "meld", face: "up"}, {id: "discard", face: "up"}]`.
Use `face: "down"` for a hidden pile. The shuffled stock is always called `draw`.
See [table play](../../domain/docs/private-holdings.md#table-play) for the acts.

A game can list `actRules`. Each has a distinct `id`, an `act` (a turn act, `lay` or
`draw-card`) and a goal condition `when`. Limit a card rule to one `pile` by id.
The first failed condition before the act refuses it with `game-rule` and the rule id.
For example, `{id: "three sevens", act: "lay", pile: "meld", when: {is: "move-is",
pieces: ["7C", "7D", "7H"]}}` requires exactly those cards in any order.
Combine alternatives with `any`. A goal or rule can test `{is: "player-laid",
piece: "7C", pile: "meld"}` while that player's card remains there.

## Single-player game

The visitor policy can include a `game` ([what a game is](../../../docs/world-and-play.md#game)) for [private play](../../simulator/docs/private-game.md).
For retrieval, see the [living game](../../simulator/test/fixtures/expedition/resources/policies/visitors.json).
The old engine accepts `expedition` inside `game`, optionally with `characters` and `fire`.
Name two distinct entities (`lightId`, `treasureId`) and two distinct spaces
(`source`, `hazard`). Return the treasure to the entry space to win. The light
and reservoir each hold `capacity` units (1–6 to bound exhaustive search).
Supply the goal text in `goal`. The game combines `litWarning` or `darkWarning`
with `retreat` on first exposure, then `urgent` on the next.

For example, given a standing sound with id `signal`, this game awards two points
when the player hears it stop and one for listening. Both awards are needed to win.

```json
{
  "points": [
    { "id": "quiet", "when": { "kind": "sound-stopped", "soundId": "signal" }, "value": 2 },
    { "id": "listen", "when": { "kind": "sensed", "sense": "listen" } }
  ],
  "maximumScore": 3,
  "ranks": [{ "score": 2, "title": "Guide" }],
  "win": { "points": ["quiet", "listen"] }
}
```

An ordinary game or a `cave` can declare how many visitors may share it with
`"visitors": { "maximum": 3 }`. Without it, a game has one visitor. The engine
sets the ceiling at 8, and validation refuses a maximum above it. An `expedition`
game takes no `visitors`.

Fire is off unless the game, a `cave` or an `expedition` included, says `"fire": true` (any
other value is refused
`INVALID_POLICY`). Then dry fuel catches, spreads and burns
([fire, water, heat and cold](../../simulator/docs/private-game.md#fire-water-heat-and-cold)).

Nobody's body is harmed in an ordinary game unless it declares `"harm": true`. Then
every player must agree to harm when they start or join, or they are refused
([breakage](../../simulator/docs/breakage.md)). Any other value is refused.

Each point id is distinct and pays once. Values are positive safe integers, defaulting
to one. The maximum defaults to the sum and must cover all points. Ranks use distinct
nonnegative score thresholds up to the maximum. The highest attained threshold gives
the title. Omit points, maximum and ranks for unscored play. Omit `win` for open play.

A win takes a nonempty set of point ids or a single event like a point's `when`.
Use `kind` with these fields, referring to ids from this visitor policy.

| Kind | Fields |
| --- | --- |
| `moved` | `spaceId` of the destination |
| `pickup`, `drop` | `objectId` |
| `put` | `objectId`, `containerId` |
| `use` | `targetId`, `use` (`strike`, `open`, `pry`, `consume`) |
| `sensed` | `sense` (`light`, `extinguish`, `listen`, `touch`) |
| `sound-stopped`, `sound-returned` | `soundId` heard by this player |
| `skill` | `test`, the id of a test of skill below, and its `result` (`good`, `fair`, `poor`) |

### Tests of skill

An ordinary game can let the player's hands decide how well an act went, a drawn bow or a cast
line, without letting their app decide what happened. List the tests in `game.skillTests`; a game
without the field has none, and plays as before.

```json
{
  "id": "swing",
  "act": { "kind": "use", "use": "strike", "targetId": "beacon.desk" },
  "does": "Swing the hammer at the desk.",
  "good": { "happens": true, "words": "The hammer rings true." },
  "fair": { "happens": true, "words": "The hammer lands." },
  "poor": { "happens": false, "words": "The hammer glances off." }
}
```

`act` names the act the test covers in a point's event form (`moved`, `pickup`, `drop`, `put`,
`use` or `sensed`), and no two tests cover the same act. `does` says what the player does, and each
result says whether the act's own effect `happens` and the `words` the player is told, each at most
500 characters. A result can only let the act happen or stop it: what the act does, the rules
decide. A point or the win that names `{ "kind": "skill", "test": "swing", "result": "good" }` is
earned by that result alone. So that a player without an app that runs the test can still finish,
the `fair` result must let the act happen, and the win (or a point it requires) cannot name a
`good` or `poor` result. A game with `ranks` cannot declare tests, since a claimed try is the
player's own word. Caves and expeditions take none. The pack is refused for what its text shows;
`winnability` proves that a player without an app can finish. How a game plays a test, and how the
winnability check counts it, is in [private games](../../simulator/docs/private-game.md#tests-of-skill).

### Rounds

An ordinary game can be played in [rounds](../../simulator/docs/rounds.md) of secret orders
settled together. Declare them in `game.rounds`:

```json
"rounds": {
  "orderers": "everyone",
  "orders": { "maximum": 2, "kinds": ["say", "drop", "pickup", "move"] },
  "sequence": ["say", "drop", "pickup", "move"],
  "conflicts": "seat",
  "waitMinutes": 1440,
  "missing": "hold"
}
```

| Field | Meaning |
| --- | --- |
| `orderers` | Who gives orders: `everyone` present when a round opens (default), or the `leader` alone |
| `orders.maximum` | Orders per visitor per round, 1 to 16 |
| `orders.kinds` | The actions orders may contain, each once: `move`, `pickup`, `drop`, `put`, `use`, `give`, `say`, `whisper`, `wait`, `listen`, `touch`, `light`, `extinguish` |
| `sequence` | The same kinds in the order a step settles them; defaults to `orders.kinds` |
| `conflicts` | What happens when orders in a step name the same thing: `none` (none of them happens, the default), `seat` (the earliest-joined visitor's does) or `lot` (a seeded draw picks one) |
| `waitMinutes` | How long a round waits for orders, 1 to 43,200 (30 days) |
| `missing` | What happens to an orderer who gave none in time: `hold` (default) or `leave` |

Sixteen orders keep 8 visitors' rounds well within a game's 256 turns. A round that sits
longer than 30 days is abandoned. Both limits are decisions of #1973.

### Hints

Omit `game.hints` or use `{ "policy": "off" }` to disable escalating hints.
Use `{ "policy": "walkthrough" }` for the next step on a shortest route to victory.
For authored hints, list one or more distinct game point ids in the order to help
with unearned points. For the game above, `game.hints` might be

```json
{
  "policy": "authored",
  "cost": 1,
  "points": [
    {
      "point": "listen",
      "nudge": "Try another sense.",
      "pointer": "What can you hear?",
      "answer": "Listen."
    }
  ]
}
```

Each hint shown costs `cost` points, a nonnegative safe integer defaulting to
zero. Use `offReason` for the disabled sentence and `unseen` for the sentence
shown when the next step requires something the guest has yet to perceive.

### Characters

An ordinary game, a `cave` or an `expedition` can list `characters` that
visitors talk to. Beside `cave`, a character cannot be the cave's lantern, one
of its items, its hermit, its tinker or a guard's target, and beside
`expedition` it cannot be the light or the treasure: the game plays those by
its own rules. Validation and `createPrivateGameWorld` refuse such a pack with
a message naming the character and its entity, such as `character
bellwater.key stands as entity "key" (bellwater.key), which is an item the
cave lets a visitor carry; …`.

```json
[
  {
    "id": "keeper",
    "placeId": "lamp-room",
    "persona": "The lighthouse keeper, tired and careful.",
    "speech": "Short sentences. Never guesses.",
    "knew": ["The lamp failed twice last winter."],
    "unavailable": "The keeper only nods."
  }
]
```

List 1 to 8 characters, matching the visitor ceiling. Each `id` is a distinct
entity and `placeId` a space of this visitor policy. The entity must stand in
`placeId` in the pack's seed, or no game starts, so look, people and talk agree
on where the character is. A character's entity cannot set `discoverBy` or
`group`: people and talk name it outright. Nor can it be anything a visitor
could move: a light, a tool, an entity with `visitorUses` or `media`, or one
whose archetype's mobility is not `anchored`, is a container, or has an
object binding that allows a move. Validation refuses such a pack with a
message naming the character and the entity, and so does starting its game.
Write `persona` in at most
2000 characters. Write `speech`, `unavailable` and each `knew` line in at most
500. `knew` holds at most 16 lines. These bounds keep one talk request small.

A character may add `declines: {help, line}`. `help` lists the help it will not give:
`lift`, `leg-up`, `hold` or `steady`. `line` is what it says when asked, in at most 500
characters. Asked for other help, it helps when its kind's body can, by the same rules as a
visitor ([together](../../kernel/docs/together.md)).

The runtime builds each answer only from what the character perceived in the
game and from `knew`, the things it knew before the game began. When no model
answers, because models are off, the budget is spent or the model failed, the
character says `unavailable`.

In an ordinary game, a character can also carry what the simulator's
[word of deeds](../../simulator/docs/private-game.md#word-of-deeds) reads:

- `owns`: distinct ids of things and places of this visitor policy that are
  the character's. Taking one, forcing a fastening on one, or bringing one
  back is a deed toward the character.
- `rounds`: its day, `[{ "placeId": "hall", "turns": 4 }, ...]`, each place it
  keeps for a positive number of the game's turns, in order, repeating. The
  first is its `placeId`; a day lasts at most 256 turns, the game's own limit.
- `trusts`: its trust in other characters by id, integers 0 to 10000; one not
  listed is trusted 5000.

Beside a cave or an expedition, which play their characters by their own
rules, these fields are refused. The game can also say when rain falls, `rain:
{ "every": 10, "lasts": 1 }`: the last `lasts` turns of every `every` (both
positive, `lasts` at most `every`). Rain takes the prints soft ground keeps.

### Fastenings

A living world lists `fastenings` directly on the visitor policy. The same fields and rules below apply except that a living lock takes no `word`. Private games also use this list unless they specify their own list under `game`. See [living fastenings](../../kernel/docs/fastenings.md).

An ordinary game can list `fastenings`: what holds a door, a passage, a
container's lid, or a thing to another thing. The simulator's
[private games](../../simulator/docs/private-game.md#fastenings) play them.

```json
[
  {
    "id": "blue-door",
    "kind": "lock",
    "on": { "spaceId": "hall", "exit": "north" },
    "keyId": "hammer",
    "withstands": 60
  },
  { "id": "chair-chain", "kind": "chain", "on": { "entityId": "chair" }, "to": "desk", "withstands": 50 }
]
```

- `id` is distinct. `kind` is `lock`, `latch`, `bar`, `wedge`, `chain` or `nail`.
- `on` is an exit, `{ spaceId, exit }`, or a listed entity, `{ entityId }`. An exit
  fastens its door: the exit and its return, paired as a remembered passage is: the
  exit's `reverse`, else the exit back that names it as its `reverse`, else the only
  way back when no other way joins the two places. One door, or one thing, carries at
  most one fastening.
- `to` names the entity a thing is held to, by a `chain`, `nail` or `lock`. A
  `chain` or `nail` needs it; without `to`, a thing's fastening shuts its lid: a
  container stands shut while it is fastened and open once it is opened or broken,
  whatever its archetype's `container.open` says.
- `keyId` names the entity whose carrying opens and fastens it, and `word`
  (one line, at most 64 characters, matched ignoring case and spacing) the word
  that does. Either works from both sides. A fastening with neither opens by hand
  only from its `on.spaceId` side, its inside.
- `withstands` is the force it stands before it breaks, a positive integer in
  kilogram-force.
- `fastened` is `false` for one that starts open; the default is `true`.
- `sealed: true` means only its key opens it: it needs `keyId`, takes no `word`,
  and no force breaks it. Seal a fastening to close a route you did not write:
  [`pack winnability`](../../simulator/docs/private-game.md#routes-traps-and-seals)
  lists each route the seal closes.

Faults refuse the pack with `INVALID_POLICY` at the field.

A character can also hold know-how from before the game in `knows`, each entry
naming a `knowHow` id of this game and how the character came by it (`cause`:
`taught`, `read` or `worked-out`), for example
`"knows": [{ "knowHow": "simple-locks", "cause": "worked-out" }]`.

### Structures

An ordinary game can list a `structure`: up to 64 parts of a building that hold each
other up. The simulator's [structures](../../simulator/docs/structures.md) settle them.

```json
[
  { "id": "post", "part": "post", "bears": 400000 },
  { "id": "beam", "part": "beam", "bears": 400000, "restsOn": ["post"] },
  { "id": "door", "part": "door", "bears": 100000, "joinedTo": ["beam"] }
]
```

- `id` is a listed entity, at most once. `part` is `post`, `beam`, `panel`, `floor` or `door`.
- `restsOn` lists the parts that carry its weight, and `joinedTo` the parts it hangs
  from; each names another part of the structure, at most once. No part may hold itself
  up through others.
- `bears` is the load in grams it bears on top of its own `mass` fact, a nonnegative
  integer.

In a living world, add `"build": { "site": "yard", "interior": "barn" }` to
each part that starts loose. Both are listed spaces. The interior must differ
from the site and the entry space. Give it ordinary ways in and out. A grounded
part can serve as a footing, a post rests on it, a beam rests on posts and
floorboards rest on the beam. Set the beam's `people` fact to 4 for a four-person
lift. See [placing parts](../../kernel/docs/breakage.md#placing-parts).

Faults refuse the pack with `INVALID_POLICY` at the field.

### Know-how

People grow by what they learn, never by levels. A world or an ordinary game can list 1
to 16 kinds of `knowHow`. Each has a distinct `id`, a `name` of at most 500
characters, and `opens`: one or more `{ "use", "targetId" }` pairs naming a
use of a thing that only someone with this know-how can perform. The pack's
`toolUses`, `targetUses` and `visitorUses` still decide whether the use exists
at all. A use two kinds open takes both, and a referee's mark takes what a
strike on its target takes. Optional `readIn` lists the things a visitor can read it in, here or held, and
optional `workedOutBy` is an event, written like a point's `when`, that teaches
it to whoever does it; in a living world it is a use. Optional `knownBy` lists the characters who
know it when a living world begins. [People](../../domain/docs/people.md) says how it is taught there.

```json
{
  "id": "simple-locks",
  "name": "picking a simple lock",
  "opens": [{ "use": "open", "targetId": "beacon.desk" }],
  "readIn": ["beacon.chest"],
  "workedOutBy": { "kind": "use", "use": "pry", "targetId": "beacon.chest" }
}
```

Know-how is held or not, with the cause that gave it: taught, read, or worked
out by doing. Doing a thing again, or any number of times, adds nothing. No
attribute or know-how can be bought: a purchase grants only a thing
([usage events](../../../docs/protocols/usage.md#purchase-grants)).

### Tiredness

A living world takes `"tiredness": { "limit": 3, "restMs": 3600000 }`. Each act of work needs
`restMs` more [world milliseconds](../../../docs/world-and-play.md#time) of rest, at most a week, and
none may bring anyone past `limit` acts ([people](../../domain/docs/people.md#tiredness)).

An ordinary game can turn on tiredness with `"tiredness": { "limit": 3 }`, a
limit from 1 to 8, and optional `warm`, a list of places of this policy where
rest is warm. See [private games](../../simulator/docs/private-game.md#know-how-and-tiredness)
for how it rises and passes. A `cave` or `expedition` game takes neither
`knowHow` nor `tiredness`.

### Private game holdings

An ordinary game can deal each visitor `holdings`: pieces only they and the rules know, such as a
hand of cards, a secret role or a sealed bid.

```json
{
  "stream": "cards",
  "pieces": [
    { "id": "key", "name": "Tower key", "description": "A brass key card." },
    { "id": "moth", "name": "Moth" },
    { "id": "gull", "name": "Gull" }
  ],
  "deal": 1,
  "outside": "count",
  "needs": [
    {
      "when": { "kind": "moved", "spaceId": "beacon.tower" },
      "piece": "key",
      "refusal": "The tower door wants a key."
    }
  ]
}
```

- `stream` names one of the manifest's `randomStreams`; validation refuses any other. Each game
  shuffles the pieces from it.
- `pieces` lists 1 to 64 pieces, each with a distinct `id`, a `name` of at most 64 characters
  and an optional `description`. Two alike cards are two ids with one name.
- `deal` is how many pieces each visitor gets on starting or joining, at most the number of pieces.
- `outside` says what the other visitors can tell from outside: `"count"`, how many pieces each
  visitor beside them holds, or `"nothing"`.
- Optional `needs` refuses an act to a visitor who does not hold `piece`, with the `refusal`
  words. `when` is an event as a point's, but never a sound's.

A cave or an expedition takes no `holdings`. [Private games](../../simulator/docs/private-game.md#holdings)
describes play.

**Holdings are hidden from other visitors, not from the world's owner.** The host keeps every
game's whole journal and state, which name every visitor's pieces, and anyone with the pack's
recorded random streams can work out a deal. Use holdings for play, never for stakes: no money,
prizes or anything that must stay secret from the owner.

## Cave policy

For a cave, supply `cave` inside `game`, and optionally `characters`, `fire` and `visitors`. The SDK validates the following
authoring contract. Starting positions come from the pack's seeded actors.
The visitor entry is home.

- `goal` gives the objective in words. `items` lists portable entities by
  unique `id`, each with a positive integer `weight` and optional `sound`
  of `hum` or `ring`. Total weight must be a safe integer. Use the entity's
  `group` for a shared noun such as stone.
- `lightId` names an item with `light: true`. `treasures` lists one or more
  distinct item IDs to return home. The light, fork and exchange trinkets
  are separate from the treasures and from each other.
- Each record in `guards` names a space `from`, an outgoing `exit` by name
  and a plain-language `refusal`. Give a directed exit at most one guard.
  Supply exactly one condition from the table below.

| Fields | Condition |
| --- | --- |
| `keyId` | Carry this item. |
| `maximumLoad` | Carry at most this nonnegative integer weight. |
| `toolId`, `targetId` | Open the route by using this item on this stationary entity. |

`decisions` declares two decision points with distinct nonportable
`actorId` values. Neither character can serve as a tool target.

- `tinker` has `fixed: "collect"`, a `choir` space away from home and a
  repeating `route` of space IDs. Each stop has an exit to the next
  distinct room, including the last stop back to the first. Supply one
  or more distinct silent items as `trinkets` in exchange order. Reserve
  them for the tinker, separate from keys and tools. Exchange one for a
  loose sounding item outside home, never an item in use or already taken.
- `hermit` has `fixed: "request-fork"`, the lost item's `forkId`, a spoken
  `request` and a `clue` to give after its return. Start the fork in the choir.

Reference validation checks declared roles and passages. It does not
establish seeded positions or prove that a particular puzzle can be solved.
