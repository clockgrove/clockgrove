# Rule primitives

`validateRuleDefinition(value, catalog, path = "rule", settings?)` checks a value against the command
catalog (`{type, version}[]`) and returns a deeply frozen, normalized `RuleDefinition`. It is pure
and total. Every refusal throws `RuleValidationError`, a `DomainValidationError` with `code` and
`path` (message `<path>: <message>`). `RULE_SCHEMA_VERSION` is `1`.

## Fields

| Field | Contract |
| --- | --- |
| `schemaVersion` | `1` |
| `id` | namespaced dotted identifier, such as `pack.rule-one` |
| `version` | positive safe integer |
| `trigger` | see [Triggers](#triggers) |
| `bindings` | ordered `{name, expression}`, at most 32; each may reference only trigger variables and earlier bindings |
| `condition` | boolean expression or `null` |
| `intents` | 1 to `maxFanout` `{commandType, commandVersion, payload}`; `payload` maps keys to expressions; each `commandType@commandVersion` must be in the catalog |
| `budget` | exactly `{maxFanout: 1..64, maxDepth: 1..8, cooldownMs}`, `0n <= cooldownMs <= 2^53` |

A rule has at most 256 expression nodes across bindings, condition and payloads. Expressions nest at
most 16 levels; a root is level 1.

## Triggers

Every trigger supplies `at` (integer), a [simulation time](../../../docs/world-and-play.md#time).

| Kind | Fields | Extra variables |
| --- | --- | --- |
| `event` | `{kind, eventType, eventVersion}` | none; read the payload with `field` |
| `schedule` | `{kind, everyMs, offsetMs}`, `0n < everyMs <= 2^53`, `0n <= offsetMs < everyMs` | `occurrence` (integer) |
| `threshold` | `{kind, objectId \| null, quantity, direction: "rising" \| "falling", value}`, `value` a bigint from `-2^53` to `2^53` | `subject` (string), `value` (integer) |
| `geofence` | `{kind, regionId, transition: "entered" \| "left", objectId \| null}` | `subject` (string) |
| `perception` | `{kind, characterId, sense, eventType, aboutId \| null, act?}` | none |

Threshold `quantity` is one of `needs.hunger`, `needs.wetness`, `resource.quantity`,
`thing.burning` (1 while the thing burns, else 0),
`thing.held` (1 while someone holds it, else 0).

A `perception` trigger fires when the character perceives such an event by that sense (a perception
modality). `eventType` is one of `PERCEPTION_RULE_EVENT_TYPES`. Its commands
run as the character ([characters](../../kernel/docs/characters.md)).
[`act`](../../kernel/docs/visitor-acts.md) waits for one act of a visitor alone.

## Expressions

Expressions are records with an `op`, typed integer (bigint), string or boolean. A binding has its
expression's type.

- `literal` `{type, value}`; an integer lies in `-2^53..2^53`.
- `setting` `{settingId}` reads the option id as a string from the world after the transition. The pack supplies the set of declared setting ids for validation. A missing value fails the binding.
- `variable` `{name}`: a trigger variable or earlier binding.
- `field` `{name, type}`: an event payload field of the declared type; event triggers only.
- `add`, `sub`, `min`, `max`: integers to integer. `lt`, `le`, `gt`, `ge`: integers to boolean.
- `eq`, `ne`: two operands of one type, to boolean.
- `and`, `or` `{left, right}` and `not` `{operand}`: booleans to boolean.

## Refusal paths

- `null` or an array: `rule`.
- A missing or extra field: that field's path (`rule.budget`, `rule.trigger.extra`).
- A bad value: `rule.schemaVersion`, `rule.version`, `rule.trigger.kind`, `rule.trigger.quantity`,
  `rule.budget.maxFanout|maxDepth|cooldownMs`.
- A `cooldownMs`, `everyMs`, `offsetMs` or threshold `value` beyond 2^53: its own path
  (`rule.budget.cooldownMs`, `rule.trigger.everyMs|offsetMs|value`).
- An integer literal outside `-2^53..2^53`: code `rule.range` at the literal's `.value`, for example
  `rule.condition.right.value`, `rule.intents[0].payload.x.value`,
  `rule.bindings[0].expression.value`.
- An expression error: the offending node, for example `rule.condition.left` for a string operand
  of integer arithmetic, or the variable node for an unknown or later binding.
- A non-boolean condition: `rule.condition`.
- No intents, or more than `maxFanout`: `rule.intents`.
- An uncatalogued command: `rule.intents[i].commandType`.
- Too many nodes or too deep: the first node past the bound.
