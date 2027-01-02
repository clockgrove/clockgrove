# Visitor policy

A pack may include one policy resource of type `clockgrove.visitor-policy` with `schemaVersion`
1. The author chooses which places and descriptions visitors can see.

- `spaces` lists records with `id`, `name`, `description`, `exits` and optional `denyEntry`.
  Each exit has a local `name` and a `to` ID in this list. Names match exactly and must be
  unique within the space. A return journey needs its own exit.
  An optional `description` on each exit gives the words for looking along it.
  Describe only what is visible from this side, even when shut. The engine adds its current state.
- `entrySpaceId` names a listed space open to visitors. A space with a `denyEntry` message
  remains visible as a destination, but visitors cannot enter it. Write the reason for them.
- `entities` lists public `id`, `name` and `description` records. Use current [world](../../../docs/world-and-play.md#world) placement
  to determine which described actors are present.

Use one spelling for a name across spaces, entities, groups, amount kinds (both forms)
and named individuals. The same rule applies to exits within each space. Comparison ignores
default-ignorable characters, normalizes Unicode (NFKC), lowercases, collapses whitespace
and drops an initial “a”, “an” or “the”. Different spellings that match produce
`INVALID_POLICY` with both spellings and their paths. Identical labels can repeat, including
a group shared by several things. Exit names still have to be unique in their space.

All other strings are nonempty and trimmed. IDs are unique within each list and must identify exactly
one manifest space or actor respectively, including across versions. Pack validation refuses
ambiguous references and invalid routes with `INVALID_POLICY`, and a second policy with
`DUPLICATE_POLICY`. Read a decoded installed resource with `parseVisitorPolicy`.

## Visitor policy fields

Use these fields alongside `entrySpaceId`, `spaces` and `entities`. A path with
`[]` describes a field on each item of that list.

| Field | What to declare |
| --- | --- |
| `sharedGuests`, `privateGuests`, `livingOnly`, `maximumPlayers` | [Who may play and where](visitor-policy/guests.md) |
| `commons` | [How guests share a world](visitor-policy/commons.md) |
| `title`, `description`, `opening` | [Public world introduction and opening premise](visitor-policy/opening.md) |
| `presentation` | [World presentation](visitor-policy/presentation.md) |
| `narrator` | [Narrator voices](visitor-policy/narrator.md) |
| `allowedMedia`, `guestMedia` | [Media kinds](visitor-policy/allowed-media.md) and the [guest subset](visitor-policy/guests.md) |
| `bringing` | [What visitors can bring](visitor-policy/bringing.md) |
| `eventPhrasing` | [Words for events](visitor-policy/event-descriptions.md) |
| `gazette` | [Gazette](visitor-policy/gazette.md) |
| `notebook` | [What visitors can record](visitor-policy/notebook.md) |
| `standingSounds` | [Sounds and their sources](visitor-policy/sounds.md) |
| `actLengths`, `rousing` | [Act durations and waking events](visitor-policy/time.md) |
| `workActs` | [Acts a standing instruction may repeat](../../kernel/docs/standing.md) |
| `steppedOutBody` | [What happens while away](visitor-policy/stepping-out.md) |
| `residentDecisions`, `residentRounds` | Resident [decisions](resident-decisions.md) and [routines](resident-rounds.md) |
| `bodies` | [Visitor bodies](visitor-policy/people.md#visitor-bodies) |
| `playerNeeds` | [Visitor care and health](player-needs.md) |
| `knowHow`, `tiredness` | [Lessons](visitor-policy/people.md#know-how) and [rest after work](visitor-policy/people.md#tiredness) |
| `mobility`, `carrying` | [Who can move things](visitor-policy/mobility.md) and [what they can carry](visitor-policy/carrying.md) |
| `waters` | [Water levels and crossings](waters.md) |
| `uses` | [Named uses in living play](visitor-policy/uses.md#named-uses-in-living-play) |
| `stateConditions` | [Conditions for changing state](visitor-policy/conditions.md) |
| `fastenings`, `structure` | [Locks and attachments](visitor-policy/objects.md#fastenings) and [building supports](visitor-policy/objects.md#structures) |
| `fire`, `harm` | [Fire and bodily harm](visitor-policy/objects.md#fire-and-harm) |
| `allowRestore` | Set to `false` to disable [restoration](../../kernel/docs/breakage.md). |
| `games` | [Living games, points and endings](visitor-policy/games.md) |
| `holdings`, `fixedPrivateSeed` | [Private pieces and repeatable deals](visitor-policy/holdings.md) |
| `entities[].manner`, `entities[].unavailable` | [Character behaviour and fallback replies](visitor-policy/manner.md) |
| `entities[].pursuitMs`, `entities[].cover`, `entities[].smell` | [Pursuit, hiding and scent](../../kernel/docs/pursuit.md) |
| `entities[].discoverBy`, `entities[].group` | [How visitors find and distinguish things](visitor-policy/discovery.md) |
| `entities[].media` | [Media found in the world](visitor-policy/found-media.md) |
| `entities[].oneLessonPerRead` | [Reading one lesson at a time](visitor-policy/people.md#know-how) |
| `entities[].toolUses`, `entities[].targetUses`, `entities[].visitorUses`, `entities[].heldToolUses` | [Allowed uses and required tools](visitor-policy/uses.md) |
| `entities[].irreversible`, `entities[].irreversibleUses` | [Uses that need confirmation](visitor-policy/uses.md) |
| `entities[].protected` | [Protection from damage](visitor-policy/games.md#protecting-a-delivery) |
| `phaseLightWords`, `spaces[].lightWords` | [Wording for local light and time of day](visitor-policy/darkness.md) |
| `entities[].light`, `spaces[].dark`, `spaces[].darkWhen`, `spaces[].lights`, `spaces[].exits[].lit` | [Light sources and travel in darkness](visitor-policy/darkness.md) |
| `spaces[].exits[].description` | Details visible from this side when looking along the way |
| `spaces[].exits[].showsDestination`, `spaces[].exits[].destinationLesson` | Whether the exit shows its destination and which [lesson](visitor-policy/people.md#know-how) reveals it |
| `spaces[].exits[].requires` | [Conditions for passage](visitor-policy/conditions.md) |
