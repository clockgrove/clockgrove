# World brief

`world-brief/1` is the YAML authoring contract checked before pack generation, map checks,
game-target scaffolding or media work. Its [JSON Schema](../schemas/world-brief.schema.json)
defines structural validation; the CLI adds ID and coordinate checks. The
[fixture brief](../../../worlds/fixture/world-brief.yaml) describes the lighthouse hall fixture
under `worlds/fixture` and is the repository's example.

```text
node packages/simulator/cli/clockgrove.mjs brief check --brief <file>
```

The command reads one YAML document without modifying it. Success returns the normalized brief
in `result.brief`, with all defaults filled. JSON Schema `default` annotations describe these
values; a general schema validator need not insert them. Validation uses the maintained MIT
libraries `yaml` and Ajv. The same check supplies normalized input to the pack generator below.

## Required answers

Required root fields are `format`, `name`, `pitch`, `view`, `player` and `quest`.
`view.dimension` is required. `player: {}` and `quest: []` are valid: the player receives defaults,
and a scene need not have a quest. Names and pitches must be nonempty strings. Objects are closed;
an unknown field is an error, so a misspelled answer is caught before later steps.

All other root fields are optional, as is every field inside actor, landmark and quest objects.
Unless a row says otherwise, a text value is a string; `""` means no instruction supplied. Defaults
apply only to omitted values, never to an explicit `null`.

## Fields, defaults and readers

The reader column names the step that consumes the field. Pack generation is described below;
map checks, game-target scaffolding and media generation remain separate steps. The check itself
reads every field.

| Field | Shape and allowed values | Default when omitted | Later reader |
| --- | --- | --- | --- |
| `format` | Literal `world-brief/1` | Required | Every reader selects this contract |
| `name` | Nonempty string | Required | Pack metadata and game target |
| `pitch` | Nonempty string | Required | Pack authoring and art direction |
| `places` | Nonempty array in walking order | One place from `name` and `pitch` | Pack spaces and visitor exits |
| `places[].name` | Distinct name with visible text | Required per place | Place and exit labels |
| `places[].description` | String with non-whitespace text | Required per place | What visitors see on arrival |
| `view` | Object | Required | Map checks and game target |
| `view.dimension` | `2d` or `3d` | Required | Map checks, game target and art |
| `view.camera` | `auto`, `overhead`, `angled`, `isometric` or `side-on` | `auto` | Game target and art |
| `view.size` | Positive safe-integer dimensions, two in 2d or three in 3d | `[100, 100]` in 2d; `[100, 100, 100]` in 3d | Map checks and game target |
| `look` | Object | Object containing its defaults below | Art |
| `look.preset` | String | `neutral` | Art |
| `look.mood` | String | `calm` | Art |
| `look.light` | String | `daylight` | Art and game target |
| `player` | Object | Required; may be empty | Pack and player scaffolding |
| `player.id` | Nonempty string | `player` | Pack and game target |
| `player.sentence` | String | `""` | Player scaffolding and art |
| `player.sheet` | String reference to a character sheet | `""` | Player scaffolding and art |
| `actors` | Array of actor objects | `[]` | Pack and art |
| `actors[].id` | Nonempty string | `actor-N`, where N is the one-based array position | Pack and quest resolution |
| `actors[].sentence` | String | `""` | Pack and art |
| `actors[].personality` | String | `""` | Pack cognition authoring |
| `actors[].voice` | Object | Object containing its defaults below | Voice media |
| `actors[].voice.source` | `designed`, `cloned`, `recorded` or `performed` | `designed` | Voice media |
| `actors[].voice.style` | String | `""` | Voice media |
| `landmarks` | Array of landmark objects | `[]` | Pack, map checks and art |
| `landmarks[].id` | Nonempty string | `landmark-N`, where N is the one-based array position | Pack, path and quest resolution |
| `landmarks[].sentence` | String | `""` | Pack and art |
| `landmarks[].at` | Safe-integer coordinates, two in 2d or three in 3d | Origin: `[0, 0]` or `[0, 0, 0]` | Map checks and game target |
| `landmarks[].roles` | Array of strings | `[]` | Pack and map checks |
| `path` | Object | Object containing its defaults below | Map checks and pack |
| `path.sentence` | String | `""` | Map authoring |
| `path.reaches` | Array of declared landmark IDs | `[]` | Map reachability checks |
| `quest` | Array of quest objects | Required; may be empty | Pack quest authoring |
| `quest[].when` | Narrative string describing a trigger | `""` | Pack quest authoring |
| `quest[].wakes` | Array of declared actor IDs | `[]` | Pack quest activation |
| `quest[].cues` | Array of declared landmark IDs | `[]` | Pack quest cues and map checks |
| `sound` | String describing sound direction | `""` | Sound media |
| `bar` | `scene`, `small-quest` or `living-world` | `scene` | Pack scope and scaffolding |
| `target` | Object | Object containing its defaults below | Game target and scaffolding |
| `target.engine` | `web`, `godot` or `unity` | `web` | Game target |
| `target.platform` | `browser`, `desktop` or `steam` | `browser` | Game target |
| `target.world` | `in-page`, `beside-build`, `localhost`, `self-hosted` or `cloudflare` | `in-page` | World connection scaffolding |

Coordinates and dimensions must be safe integers (between -9007199254740991 and 9007199254740991,
with dimensions positive), matching the existing CLI envelope's numeric encoding. Fractional,
nonfinite and unsafe numbers receive field errors. Negative zero is normalized to zero.
YAML aliases are supported, with independent defaults for each occurrence and the parser's alias
expansion protection retained; cyclic aliases cannot represent a brief.

The default extent of 100 is an authoring choice, not a runtime or map limit. Coordinates use the
brief's own map units; conversion to engine units belongs to the later map/target step. The check
verifies dimensions. For `side-on`, the dimension must be `2d`, every landmark must be on the
horizontal ground line (`y=0`), and its x coordinate and generated one-unit collider must fit inside
the declared width (`0 <= x` and `x + 1 <= view.size[0]`). Diagnostics name the offending landmark.
Paths reference these checked landmarks and run along the same ground line; the second size value
is a display extent, not a walkable vertical axis. No conversion to screen coordinates affects
these checks. Other views do not check landmark bounds or route traversability.
Sheet references and media descriptions are checked as strings; this command does not load media,
fetch a sheet or grant permission to clone a voice.

## References and target compatibility

Actor and landmark IDs occupy one unique namespace, including defaulted IDs. The player ID is
separate and may coincide with an actor or landmark ID. Omitted
actor and landmark IDs receive deterministic one-based position defaults (`actor-N` and
`landmark-N`); use explicit IDs when reordering entries should preserve references. Duplicate actor
IDs, duplicate landmark IDs and collisions between those two categories are refused.
References are case-sensitive and exact. `path.reaches` and `quest[].cues` name declared landmarks;
`quest[].wakes` names declared actors. The player is not an actor declaration. Narrative fields
such as `quest[].when` are text, never parsed for hidden ID references.

Web, Godot and Unity are peers in this engine-neutral format. The format rules out
`target.engine: unity` with `target.world: in-page`, including when `in-page` comes from the
default. No other engine/platform/world combination is forbidden by this version.

## Confrontation declarations

An optional `confrontations` array declares encounters between the player and a resident. Omission
leaves the field absent in normalized output; an explicit empty array stays empty. Entries are
closed objects with all fields required:

```yaml
confrontations:
  - id: keeper-standoff
    kind: standoff
    resident: beacon.master
    at: beacon.lamp
    trigger: {kind: interact}
    tell: The keeper braces, then looks away.
    outcomes:
      win:
        playerTo: beacon.lamp
        residentTo: beacon.cistern
        memory: The visitor held their ground; I yielded the lamp.
      lose:
        playerTo: beacon.larder
        residentTo: beacon.lamp
        memory: The visitor retreated; I kept the lamp.
```

`kind` is `duel`, `standoff` or `chase`. `resident` names a declared actor; `at` names the landmark
where interaction starts the encounter. `tell` describes the opponent's readable cue. Each outcome
names the player and resident destination landmarks and the resident's memory of the result.
All identifiers, the tell and memory strings must be nonempty. Actor and landmark references accept
the same explicit or position-defaulted IDs as quests. Confrontation IDs are unique within their own
namespace and may coincide with actor or landmark IDs. Unknown references and duplicate encounter IDs
use the existing `BRIEF_UNKNOWN_REFERENCE` and `BRIEF_DUPLICATE_ID` diagnostics with scalar field paths.

Generated packs compile these declarations into native local confrontation actions and resident
memories. The [in-page host](in-page-host.md#local-confrontations) describes the finite [turn](../../../docs/world-and-play.md#words-with-no-special-meaning)
controls, outcome placement and replay. Generated player and resident travel capabilities let both
participants reach declared encounter landmarks before interaction. `brief check` refuses
`BRIEF_CONFRONTATION_DISTANCE` when travel between origin and any encounter/outcome destinations, or
between those destinations, exceeds 60000 units: one native decision interval at 1000 units/second.
Confrontations introduce no injury, health or weapon inventory.

## Check results

The command uses the [CLI envelope and exit codes](cli.md#output-envelope). A valid brief exits 0
with the fully defaulted `result.brief`. A structurally invalid brief or a reference/compatibility
failure exits 1. `result.errors` lists each failing field path and reason; `refusal` identifies
the first error. Structural errors do not suppress independently checkable reference or target
errors; malformed branches are skipped by reference checks. Paths use dot notation and zero-based array indexes, such as
`landmarks[2].roles`, `path.reaches[0]` or `quest[0].wakes[0]`.

A missing or unreadable file exits 3 with `INPUT_UNREADABLE`; malformed YAML exits 3 with
`NOT_WORLD_BRIEF_YAML`. Both use `refusal.path: --brief`.
Bad CLI options use exit 2. The checker writes no files on success or failure.


## Generate a playable pack

```text
node packages/simulator/cli/clockgrove.mjs pack from-brief --brief <file> --out <dir>
node scripts/check-world-pack.mjs --pack <dir>
```

`pack from-brief` reads the brief through the same validator as `brief check`, including defaults
and field paths on refusal. The output directory must not already exist. Generation uses no paid
calls, model calls or media generation. Equal normalized briefs produce byte-identical pack source
and the same built artifact hash, independent of the output directory.

The generated `brief.json` preserves normalized input. Authoring sidecars `map.json`,
`presentation.json` and `dialogue.json` hold the layout, graybox bindings and scripted lines;
`scenarios/quest.json` holds the executable quest. These sidecars are separate from the built
artifact. The first place holds the player, declared actors and landmark objects. Its map retains
landmark coordinates, roles and the declared path. It includes initial states, colliders and silent
sound-emitter placeholders; graybox presentation bindings can be replaced by a later art step.
Landmark objects begin in the `idle` state with a one-unit box collider per map axis. These are
initial authoring defaults, not limits or changes to the supplied coordinates.
The player has neutral Personality defaults because the brief has no player personality field;
actor personality words feed their deterministic Personality components. Personality strings are
split at Unicode character boundaries within the component's 512 UTF-16 code-unit bound.
Talk is scripted: generated Conversation mode components carry fixed `scriptedLines`, used by
both native Talk and simulator questions before any model responder can be selected. Replies
use the actor description by default and the matching chapter line for a chapter cue. Each line
is truncated at a Unicode character boundary to the Talk contract's 1024 UTF-8 octet bound.

The quest scenario follows the declared path, then moves the player and each waking actor to
the ordered cue positions. `dialogue.json` supplies fixed lines from actor descriptions and quest
`when` text for clients, while native Conversation mode components bind those lines to executable
scripted replies. Each chapter asks its waking actors independently of movement, including chapters
with no cues or cues already occupied. The brief's `when`
text remains narrative rather than executable natural language.
An empty quest remains valid. Native bigint coordinates preserve the brief's entire safe-integer
range, including unvisited landmarks, without scaling or clamping. Travel longer than one native
decision interval uses intermediate movement legs that preserve the exact final destination.
Long quests group consecutive
movement commands into bounded scenario batches, preserving every ordered cue visit and chapter
wake. Generation pins the clock policy, named random streams, seed
commands and `expectedSeedProjectionHash`, and records the scenario reference for conformance.
Map reachability, collision clearance and emitter coverage checks remain a separate step.

### The generated world

Guests enter a [living world](../../../docs/world-and-play.md#game). By default the brief's
`name` and `pitch` describe its single place. To make a walk, list the places in order.

```yaml
places:
  - name: Quay
    description: Boats rock in their berths.
  - name: Steps
    description: A rusted rail leads down.
  - name: River
    description: The tide has turned.
```

Each place gets its own physical space and coordinate frame. The
[visitor policy](../../world-pack-sdk/docs/visitors.md) joins each pair of neighbors in both
directions. Each exit takes the destination's name. From Quay, go to Steps, then River.
Return via Steps. Use distinct names under the visitor spelling rules. For example, `River`
and `the river` together produce `BRIEF_PLACE_NAME` at the second name.

The first place is the entry (`brief.map`). The graybox map, path, scripted quest movement
and confrontations stay there. Further spaces (`brief.map-2`, `brief.map-3`, …) start empty.
Visitors see actors and landmarks as things. A thing is
named from the last part of its ID (`beacon.tide-table` is "Tide table"), from the whole ID where
that name is taken, and with a number where both are. Its `sentence` describes it.

A quest that cues a landmark or wakes an actor becomes a solo game that starts with the world. Each
distinct cued landmark and woken actor is a point, earned by examining it, up to the 32 points a
game may have; earning all of them wins, and the world goes on. The chapters' `when` text says how
to win and the last one is told at the end, each cut to 512 UTF-16 code units. Without such a
chapter the world has no game. The generator writes no hints and hides nothing.

The clock policy's [`time`](../../../docs/protocols/time-with-play.md#which-worlds-have-it) is
`either`: time runs on its own, as in the in-page host, unless whoever starts a private world picks
play. `pack winnability --pack <dir> --game quest --search win` plays the game.

### Generator ownership and hand edits

The generator owns the initial layout, generated identities and resource references, landmark
states and colliders, emitter descriptors, graybox bindings, scripted talk, quest scenario and
pinned genesis. Keep the original brief as the reproducible starting point. Regeneration creates
a fresh directory; it does not merge a person's edits into an existing pack.

After generation a person may edit the pack source: refine Personality and scripted dialogue,
change quest steps, and replace graybox presentation bindings with reviewed art or audio assets.
An art-only pass must keep every landmark position and collider unchanged. Map and presentation
sidecars are authoring inputs for later tooling, separate from the engine's pack resource schemas.
No generated image, audio or voice asset is referenced by the initial pack.

When editing committed simulation content, follow the usual [pack version and compatibility
rules](../../world-pack-sdk/docs/source-and-compatibility.md): raise the minor version, update
resource hashes, re-record the seed projection when affected, update scenario pack versions and
regenerate scenario references for review. Run [pack conformance](conformance.md) after edits.
