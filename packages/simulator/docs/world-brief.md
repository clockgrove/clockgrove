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
libraries `yaml` and Ajv. This contract does not implement the downstream generators.

## Required answers

Required root fields are `format`, `name`, `pitch`, `view`, `player` and `quest`.
`view.dimension` is required. `player: {}` and `quest: []` are valid: the player receives defaults,
and a scene need not have a quest. Names and pitches must be nonempty strings. Objects are closed;
an unknown field is an error, so a misspelled answer is caught before later steps.

All other fields are optional, including every field inside actor, landmark and quest objects.
Unless a row says otherwise, a text value is a string; `""` means no instruction supplied. Defaults
apply only to omitted values, never to an explicit `null`.

## Fields, defaults and readers

The reader column names the later step that consumes the field. Those steps are separate
Objectives; no promise that they run today is implied. The check itself reads every field.

| Field | Shape and allowed values | Default when omitted | Later reader |
| --- | --- | --- | --- |
| `format` | Literal `world-brief/1` | Required | Every reader selects this contract |
| `name` | Nonempty string | Required | Pack metadata and game target |
| `pitch` | Nonempty string | Required | Pack authoring and art direction |
| `view` | Object | Required | Map checks and game target |
| `view.dimension` | `2d` or `3d` | Required | Map checks, game target and art |
| `view.camera` | String describing the camera | `auto` | Game target and art |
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
verifies dimensions, not whether landmarks fit inside the extent or a route is traversable.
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
