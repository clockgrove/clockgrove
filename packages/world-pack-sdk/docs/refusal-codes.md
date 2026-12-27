# Refusal codes

These codes are stable.

`MALFORMED_SOURCE`, `UNKNOWN_FIELD`, `MISSING_FIELD`, `UNSUPPORTED_SCHEMA_VERSION`,
`INVALID_IDENTITY`, `INVALID_VERSION`, `INVALID_VERSION_RANGE`, `ENGINE_INCOMPATIBLE`,
`MISSING_DEPENDENCY`, `INCOMPATIBLE_DEPENDENCY`, `AMBIGUOUS_DEPENDENCY`, `DEPENDENCY_CYCLE`,
`UNKNOWN_CUE`, `UNKNOWN_ASSET`, `DUPLICATE_IDENTITY`, `UNKNOWN_COMPONENT_VERSION`, `UNDECLARED_COMPONENT`,
`UNSUPPORTED_CAPABILITY`, `INVALID_RESOURCE_PATH`, `MISSING_RESOURCE`, `UNREFERENCED_RESOURCE`,
`MISSING_MEDIA_FILE`, `WRONG_MEDIA_KIND`, `HASH_MISMATCH`, `MALFORMED_RESOURCE`, `RESOURCE_IDENTITY_MISMATCH`, `MISSING_CLOCK_POLICY`,
`DUPLICATE_CLOCK_POLICY`, `INVALID_CLOCK_POLICY`, `MISSING_RANDOM_STREAM`,
`UNSUPPORTED_RANDOM_ALGORITHM`, `INVALID_RANDOM_STREAM`, `INVALID_HASH`, `LIMIT_EXCEEDED`,
`INVALID_SPACE`, `INVALID_RULE`, `INVALID_CAPABILITY`, `UNKNOWN_CAPABILITY`, `UNKNOWN_COMMAND`,
`INVALID_SEED_COMMAND`, `INVALID_POLICY`, `SURFACE_BUDGET_EXCEEDED`, `INVALID_MIGRATION`,
`AMBIGUOUS_MIGRATION`, `MIGRATION_GAP`, `UNSUPPORTED_MIGRATION`, `INVALID_MIGRATION_CURSOR`,
`DUPLICATE_POLICY`, `UNKNOWN_SPACE`, `INVALID_PLACEMENT`, `UNSUPPORTED_POLICY`, `UNKNOWN_PARENT`,
`PARENT_CYCLE`, plus the domain composition codes (`MISSING_DEFINITION`, `DEFINITION_CYCLE`,
`INVALID_OVERRIDE`, ...).

Example paths include `manifest.actors[0].archetype` or
`manifest.archetypes[0]#traits[["routine.ghost",1]]`; a number that is not a safe integer is
`MALFORMED_RESOURCE` at its own path, such as `manifest.policies[5]#bringing.recording.perVisitor`. `HASH_MISMATCH` messages state both values:
`declared hash differs from the supplied bytes: expected <sha256>, actual <sha256>`.

`checkCapabilityCommand` refuses with `CAPABILITY_NOT_HELD` at `capability` and
`CAPABILITY_COMMAND_UNDECLARED` at `type`, or `CAPABILITY_ACTOR_MISMATCH` at
`payload.<actorField>` ([collections](collections.md)).

[word-budget]: # (123)

## Specific cases

| Code | Path | Cause |
| --- | --- | --- |
| `DUPLICATE_IDENTITY` | entry | repeated asset id or cue |
| `UNKNOWN_CUE` | `manifest.cueBindings[i].cue` | unknown kind |
| `UNKNOWN_ASSET` | binding `effect` or `sound` | undeclared asset id |
| `MISSING_FIELD` | `manifest.cueBindings[i]` | neither effect nor sound |
| `MALFORMED_SOURCE` | `ports.limits.<name>` | below [default](source-and-compatibility.md#size-limits) |
| `MISSING_RANDOM_STREAM` | `manifest.randomStreams` | no named stream |
| `UNSUPPORTED_RANDOM_ALGORITHM` | `manifest.randomStreams[i].algorithm` or `.algorithmVersion` | unsupported kernel algorithm/version |
| `UNKNOWN_PARENT`, `PARENT_CYCLE` | space or region | invalid place hierarchy ([collections](collections.md)) |
| `INVALID_POLICY` | `manifest.policies[i]#policy.ecology.sources` | ecology `sources`, even empty |
| `INVALID_RULE` | `manifest.rules[i]#rule.intents[j].commandType` | unbacked inventory offer (`rule.closed-world`) |
| `INVALID_SEED_COMMAND` | `manifest.seedCommands[i].payload` | unbacked offer or creation with positive inventory. Initialize inventory in actor resource components |
| `SURFACE_BUDGET_EXCEEDED` | `manifest.policies[i]#policy.surfaces.zones` or `...zones[j].markCapacity` | exceeds `budgets.zones` or `budgets.marksPerZone` ([`surface.budget@1`](../../domain/docs/surfaces.md)). No truncation |
| `INVALID_POLICY` | surface path | malformed declaration |
| `INVALID_POLICY` | `manifest.policies[i]#policy.utility.ambiguity.schemaVersion` or `#policy.lifecycle.schemaVersion` | any version but 2 ([utility](../../domain/docs/utility.md), [lifecycle](../../domain/docs/lifecycle.md)) |
| `INVALID_POLICY` | the consolidation policy member | an invalid bound, version, or opt-out actor ([consolidation](../../../docs/protocols/consolidation.md#policy)) |
| `MISSING_MEDIA_FILE`, `WRONG_MEDIA_KIND`, `LIMIT_EXCEEDED` | `manifest.policies[i]#policy.entities[j].media.file` | the pack lacks the file, or it is of another kind or too large; the message names thing and file ([found media](visitor-policy/found-media.md)) |
| `INVALID_POLICY` | disclosure field | malformed declaration or reference |
| `DUPLICATE_POLICY` | second policy entry | repeated consolidation or disclosure policy |

At run time, an unbacked offer or a positive-inventory object creation is a kernel
`precondition-failed` refusal with check `resource.closed-world@1`
([containment](../../kernel/docs/containment.md)).

[word-budget]: # (272)
