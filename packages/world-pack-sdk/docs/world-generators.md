# World generators

A pack may declare one world generator. It holds room and thing parts written in advance, the rules
for joining them into a world, and what the made world must satisfy. A pack with a generator holds
no visitor policy and no `manifest.facts` of its own: the generator makes both. `clockgrove pack make`
makes a world from the pack and a seed ([made worlds](../../simulator/docs/made-worlds.md)).

## Declaration

Add a `manifest.policies` entry whose resource has `type: "clockgrove.world-generator"`.
`parseWorldGenerator` checks it, and `validateWorldPack` accepts at most one (`DUPLICATE_POLICY`).

| Field | Shape |
| --- | --- |
| `schemaVersion` | `1` |
| `id` | a namespaced identity; made ids are `<id>.place-<n>` and `<id>.thing-<n>` |
| `version` | a nonempty string, recorded with every made world |
| `attempts` | 1 to `GENERATOR_ATTEMPT_LIMIT` (64): how many seeds one make tries |
| `places` | `{ min, max }`, 1 to `GENERATOR_PLACE_LIMIT` (32): how many places a world has |
| `things` | optional `{ min, max }`, 0 to `GENERATOR_THING_LIMIT` (8) per place; default none |
| `attach` | `previous`: each new place joins the one made before it, a chain such as a tower; `any`: any earlier place, a tree |
| `joins` | `[{ exit, back }]`: the exit from the earlier place to the new one, and the way back |
| `rooms` | room parts: `{ id, name, description, facts, at?, denyEntry? }` |
| `items` | optional thing parts: `{ id, name, description, article?, proper?, archetype, facts }` |
| `requires` | optional `{ walkthrough: { min, max } }`: the [turns](../../../docs/world-and-play.md#words-with-no-special-meaning) the shortest win must take |

Items follow [names in sentences](visitor-policy/names.md). Give a candle `"article": "the"`
or mark Excalibur with `"proper": true`. The maker copies the reading to every instance.
With neither field the name stays bare and the pack check lists it once under `MISSING_ARTICLE`.

Part ids are lowercase words (`[a-z][a-z0-9-]*`), unique within rooms and within items. A room's `at`
is `first`, `middle` or `last`. Without it, the room may stand anywhere. The first place made is the
entry, and the last is the goal. `denyEntry` is the visitor-policy refusal for that room. A thing's
`archetype` must be a manifest archetype id. `facts` maps the [plain facts](facts.md) of the part's
kind (place facts for rooms, thing facts for items) to values `factValue` accepts.

`INVALID_POLICY` is refused when a value is outside its bounds, a fact is of the wrong kind or has a
bad value, a position (`first`, then `last` when `places.max > 1`, then `middle` when
`places.max > 2`) has no room, places beyond the first have no join, or things per place have no
part. Unknown and missing fields refuse `UNKNOWN_FIELD` and `MISSING_FIELD`, and repeated part ids
refuse `DUPLICATE_IDENTITY`.

## Limits

The limits are decisions, not measurements. Each attempt runs a full winnability search, so 64
attempts bound one make at 64 searches. The search grows with the number of places, and 32 places
keep a made tree well inside the living search’s default of 1,000 positions
([`WINNABILITY_POSITION_LIMIT`](../../world-toolchain/src/living-checks.ts)). Each made thing is one more fact subject
to check, which is why a place holds at most 8.

## Words written earlier

Every name, description and fact of a made world comes from the parts. A made world never asks a
model for words or facts.
