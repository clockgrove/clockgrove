# Spaces, rules, capabilities and seed commands

**Command catalog.** `WorldPackPorts.commandCatalog` is an optional
`readonly { type: string; version: number }[]`; the simulator passes the kernel's
`worldRegistryIdentity().commands`. Without it, intents, capabilities and seeds refuse (`UNKNOWN_COMMAND` or `INVALID_RULE`).

[word-budget]: # (36)

## Spaces

A resource listed in `manifest.spaces`: `{ id, version, frame, regions, anchorGraph, parent? }`.

| Field | Contract |
| --- | --- |
| `frame` | a domain `SpatialFrame` (bigints as `$bigint`), checked by `validateSpatialFrame` |
| `regions` | at most `limits.regions` (64) domain regions in that frame (`parseSpatialRegion`); may carry `parent` and `dwell` ([spatial contracts](../../domain/docs/spatial.md#semantic-hierarchy-and-dwell)) |
| `anchorGraph` | `null` or `parseAnchorGraph` input in that frame |
| `parent` | optional `{ id, version }`: another pack space, the semantic parent; exposed as `SpaceEntry.parent` (`null` when absent) |

Domain refusals are `INVALID_SPACE` at `manifest.spaces[i]#frame...`, `#regions[j]...`,
`#anchorGraph...` or `manifest.spaces[i].parent...`. An `id` or `version` unlike the manifest entry
is `RESOURCE_IDENTITY_MISMATCH`; an extra field is `UNKNOWN_FIELD`; a non-record is
`MALFORMED_RESOURCE`.

Across the pack, the place hierarchy must name only declared places and be acyclic. A region may name
a region of another pack space.

- An unknown parent is `UNKNOWN_PARENT` at `manifest.spaces[i].parent` or
  `manifest.spaces[i]#regions[j].parent.regionId` (`.version` for another version of a declared
  region).
- A cycle is `PARENT_CYCLE` at its first space or region in that order.
- The domain checks a parent's `worldId` and `timelineId` at genesis.

[word-budget]: # (187)

## Rules

A resource listed in `manifest.rules`: a domain `RuleDefinition`, checked by
`validateRuleDefinition(doc, commandCatalog, "rule")` ([rules](../../domain/docs/rules.md)). A
`RuleValidationError` becomes `INVALID_RULE` at `manifest.rules[i]#<error.path>`, for example
`manifest.rules[0]#rule.intents[0].commandType`. `ValidatedWorldPack.rules` holds the frozen
definitions sorted by id then version; `ruleEntries` holds their resource entries.
A `perception` trigger naming no actor of the perception policy is `INVALID_RULE` at
`#rule.trigger.characterId` ([characters](../../kernel/docs/characters.md)).

`lintWorldPack(validated)` returns advisory `{ code, path, message }` findings that never refuse a
pack. `UNKNOWN_EVENT_VERSION` at `<resource path>#rule.trigger.eventVersion` flags an event trigger
on a world event type at a version other than its one version, such as `routine.selected@1`. Such a
rule never fires. `MATERIAL_UNSORTED`: [facts](facts.md#element-classes).

[word-budget]: # (100)

## Capabilities

Inline in `manifest.capabilities`: `{ id, version, kind, commands: [{ type, version, actorField? }] }`.

- `kind` is `inspect`, `embodied-dialogue`, `interpreted-perspective`, `influence` or
  `operator-authoring`, else `INVALID_CAPABILITY`.
- Every command must be in the catalog (`UNKNOWN_COMMAND`).
- A repeated id and version is `DUPLICATE_IDENTITY`.
- At most `limits.capabilities` (256) capabilities.

[word-budget]: # (50)

## Seed commands

Inline in `manifest.seedCommands`, in execution order, at most `limits.seedCommands` (1024; more is
`LIMIT_EXCEEDED`): `{ key, type, version, payload }`.

- `key` uses the identity format and is unique (`DUPLICATE_IDENTITY`).
- Type and version must be in the catalog (`UNKNOWN_COMMAND` at `.type`).
- `payload` is required (`MISSING_FIELD`) and must be a plain data record `ports.canonicalBytes`
  encodes (`INVALID_SEED_COMMAND`).
- A command the domain's `closedWorldRefusal` names (an unbacked `resource.offer`, a
  positive-inventory `object.create`) is `INVALID_SEED_COMMAND` at
  `manifest.seedCommands[i].payload`.

Order is kept and hashed. Nothing runs here.

[word-budget]: # (84)

## Actors

Actor documents list `capabilities` as declared `{ id, version }` refs (`UNKNOWN_CAPABILITY`
otherwise). Optional fields:

- `placement: { space: { id, version }, coordinates: [bigint...] }`. An undeclared space is
  `UNKNOWN_SPACE`. Coordinates of the wrong count, a non-bigint, or (when the space has regions) a
  point outside every region is `INVALID_PLACEMENT`. Boundaries count as inside.
- `initialGoals` supplies governed `goals.md` for a placed actor. Provide nonblank Unicode Markdown
  without NUL, at most 8192 UTF-8 bytes. The actor resource hash pins those bytes. An authorized
  operator uses the [document change route](../../../docs/protocols/context-assembly.md#proposers).
- `lifecycle: { householdId, parentIds, generation, bornAt }`: a nonempty `householdId`, sorted
  unique object-id `parentIds`, a nonnegative safe-integer `generation` and a nonnegative bigint
  `bornAt`. A non-record (including `null`) is `MALFORMED_RESOURCE` at `manifest.actors[i]#lifecycle`;
  a wrong-typed or out-of-range field is `MALFORMED_RESOURCE` at `...#lifecycle.<field>`. A missing
  field is `MISSING_FIELD` and an extra one `UNKNOWN_FIELD`, both at that path.

**`ValidatedWorldPack.definitions`** holds the decoded, frozen `traits`, `archetypes` and `actors`,
sorted by id and version. Actors include `capabilities`, `placement` and `lifecycle` (`null` when
absent). A consumer resolves effective objects from it without re-decoding resources. It is in no
hash document.

[word-budget]: # (186)

## Commands through a capability binding

`checkCapabilityCommand(validated,{actorId,capability:{id,version},type,version,payload?})` is pure.
It decides whether a command submitted through an actor's binding is accepted:

- the actor in `definitions.actors` must hold the binding, else `CAPABILITY_NOT_HELD` at
  `capability` (also for an undeclared actor);
- the bound capability must declare the command's type and version, else
  `CAPABILITY_COMMAND_UNDECLARED` at `type`;
- optional `actorField` requires `payload[actorField] === actorId`, else
  `CAPABILITY_ACTOR_MISMATCH` at `payload.<actorField>`. `brief.travel` binds `objectId`: self-movement only.

It returns `{ok:true,value:{actorId,id,version,kind}}` or `{ok:false,error}`. It does
not authorize the submitter. The scenario runner uses it for `via` steps.

[word-budget]: # (89)

## Actor command policy

`{ type: "clockgrove.actor-command-policy", schemaVersion: 1, callsPerTurn, commands, actorId? }`
lists commands actors may propose autonomously. Without this policy actors propose none.
The SDK checks it but omits it from the validated pack.

- `actorId` selects one declared actor. Omit it for all actors.
- `callsPerTurn` must be `1`: a [turn](../../../docs/world-and-play.md#words-with-no-special-meaning) carries one command.
- `commands` is a list of unique command types, possibly empty. Each must appear in some pack
  capability's `commands` (any version).
- Other keys, a wrong `schemaVersion` or a bad field are `INVALID_POLICY` at
  `manifest.policies[i].<field>`.

For `world.weather.set` v2, propose only `rainIntensity` as a canonical decimal integer string
(0–10000 basis points). The runtime sends a number and omits `quantity`.

Generic resource proposals use `{ schemaVersion: 1, quantity: 1 }` plus one to four actor-supplied fields.
Names use lower camel case (64 characters maximum), excluding `schemaVersion` and `quantity`.
Values match `[A-Za-z0-9][A-Za-z0-9._:-]{0,255}`. The SDK accepts any declared command.
The world validates payloads. `resource.offer` and `resource.transfer` fit this shape.
`boundary.exchange` requires five fields.

[word-budget]: # (166)

## Memory disclosure policy

A pack may declare one policy resource with type `clockgrove.disclosure-policy`, `schemaVersion: 1`
and `actors`. Each entry names a declared `actorId` and an ordered `withhold` list. Each rule has
an `id` and at least one selector. `kinds` selects `belief` or `episode`. `about` selects a
declared object's ID. With both selectors present, a memory must match both. The first matching
rule determines the exclusion. An empty list allows every memory already admitted by retrieval.

The policy has at most 256 actor entries, 16 rules per actor and 16 object IDs per rule. Rule IDs
are unique per actor and match `[a-z0-9][a-z0-9._-]{0,63}`. Actors and selector values cannot
repeat. A malformed field or undeclared reference is refused at its field path.

[word-budget]: # (121)

## Behaviour policy

A policy resource `{ type: "clockgrove.world-behavior-policy", policy }`. `policy` is a domain
`WorldBehaviorPolicy` accepted by `validateWorldBehaviorPack`; refusals are `INVALID_POLICY` at
`manifest.policies[i]#policy...`, with the path taken from `DomainValidationError.path`. Unknown sections are `INVALID_POLICY` at `...#policy.<section>`.
Exposed as `ValidatedWorldPack.behaviorPolicy` (`null` when absent). Bigints use
`{"$bigint": "n"}`.

| Section | Domain contract |
| --- | --- |
| `environment` | [environment](../../domain/docs/environment.md) |
| `ecology` (plants and yield, water holders) | [ecology](../../domain/docs/ecology.md), [weather water holders](../../domain/docs/ecology.md#weather-water-holders) |
| `resourceAccess` | [sharing and competition](../../kernel/docs/utility-decisions.md#sharing-and-competition-at-a-holder) |
| `processes` | [declared processes](#declared-world-processes) |
| `stances` | [how a character treats each subject](../../kernel/docs/stances.md) |
| `boundaryExchanges` | [boundary exchanges](#boundary-exchange-authoring) |
| `wellbeing`, `utility`, `lifecycle` | [wellbeing](../../domain/docs/wellbeing.md), [utility](../../domain/docs/utility.md), [lifecycle](../../domain/docs/lifecycle.md) |
| `surfaces` | [surface authoring](#surface-authoring) |

Genesis requires food holders for yielding plants.

[word-budget]: # (126)

### Declared world processes

`processes` lists up to 64 ordered off-screen processes: `{id, principalId, firstAtMs,
periodMs, command: {type: "resource.transfer" | "amount.settle", payload}}`.

- Standard `resource.transfer` payloads (`schemaVersion: 1`) debit existing holders, never creating inventory.
- [`amount.settle`](../../domain/docs/amounts.md#rules-over-world-time) makes or uses up an amount by a rule; `policy.amounts` declares [kinds and recipes](../../domain/docs/amounts.md#declaring-kinds).
- `firstAtMs` and `periodMs` are positive bigint milliseconds, at most 2^53.
- Ids are unique, 1–512 characters without outer whitespace. `principalId` is a validated principal.
- Unknown fields, unsupported commands and malformed payloads are `INVALID_POLICY` at their path.

Genesis seeds `{processId, nextAt}` at the first cadence instant on or after the world epoch.
Each attempt and its refusal or transfer are journaled under the declared principal ([kernel ecology](../../kernel/docs/ecology.md)).

[word-budget]: # (118)

### Surface authoring

`surfaces` declares named zones on objects or regions, bounded channels on them (wear, mud, wet)
with named, overlapping bands, the interactions that change them, and a budget. A channel heals by
`time`, `rain` or `growth`; the last two need `environment`. A region zone may name a `traffic`
interaction that every entering object applies.

```json
{
  "surfaces": {
    "schemaVersion": 1,
    "budgets": { "zones": 8, "marksPerZone": 4 },
    "channels": [
      { "id": "wear", "max": 100, "carried": false,
        "bands": [ { "name": "fresh", "min": 0, "max": 9 }, { "name": "scuffed", "min": 10, "max": 59 },
                   { "name": "scarred", "min": 40, "max": 100 } ],
        "recovery": { "driver": "time", "amount": 1, "periodMs": { "$bigint": "3600000" } } }
    ],
    "zones": [
      { "id": "post-bark", "host": { "kind": "object", "objectId": "post" },
        "channels": [ { "channel": "wear", "initial": 0 } ], "markCapacity": 4 }
    ],
    "interactions": [
      { "id": "scratch", "effects": [ { "channel": "wear", "kind": "add", "amount": 30 } ], "leavesMark": true }
    ]
  }
}
```

A budget overrun is `SURFACE_BUDGET_EXCEEDED` ([refusal codes](refusal-codes.md)); a malformed
declaration is `INVALID_POLICY` at its path. Genesis seeds each zone at its `initial` values. The
full declaration is in [domain surfaces](../../domain/docs/surfaces.md); commands and healing are in
[kernel surfaces](../../kernel/docs/surfaces.md).

[word-budget]: # (204)

### Closed-world authoring

Declare all initial inventory in genesis actor resource components. Later food and water increases
must come from rain collection, finite plant-stage yield, transfers from existing holders or
declared finite boundary imports ([domain ecology](../../domain/docs/ecology.md)).

- An ecology `sources` field, even an empty list, is `INVALID_POLICY` at
  `manifest.policies[i]#policy.ecology.sources`.
- `resource.offer` and object creation with inventory cannot supply material. Create an empty
  holder, then transfer declared material into it.
- Rules that could mint material are refused at validation.
- A household that fills a bowl names a finite donor in its process `resource.transfer`. When the
  donor runs out, the transfer is refused and journaled; nothing refills it.

[word-budget]: # (108)

### Boundary exchange authoring

`boundaryExchanges` lists up to 64 ordered off-map sources and sinks:

```json
{
  "boundaryExchanges": [
    { "id": "neighbours-bins", "name": "The neighbour's bins down the street",
      "kind": "food", "supply": 8, "absorb": 2, "actorIds": ["keeper"] }
  ]
}
```

`supply` and `absorb` are required nonnegative safe-integer lifetime quotas; zero disables that
direction. They never refill. Actor ids must name in-world actors with needs. `boundary.exchange`
takes the boundary id, actor id, carried holder id, resource kind, `import` or `export`, and a
positive quantity. It journals the trip atomically. Omit the list for a tight world. See
[domain ecology](../../domain/docs/ecology.md#declared-boundary-exchanges) and
[kernel containment](../../kernel/docs/containment.md#finite-boundary-trips).

[word-budget]: # (101)

### Routine utility

In `policy.utility` (`clockgrove.routine-utility`), `"scaleExpectationByNeed": true` changes only
the [expectation term](../../kernel/docs/utility-decisions.md) from `expectation*expectationWeight`
(default, `false`) to `floor(expectation*expectationWeight*needBps/10000)`. Use raw hunger for food,
thirst for water and `min(10000,wetness+rainIntensity)` for shelter. Zero need removes the bonus.
10000 preserves it.

[word-budget]: # (39)

### Routine repertoire

See [routine declarations](../../domain/docs/utility.md#routine-repertoire), including
`utility.familySafety`: stages, reunion distance, refuge and rain threshold.

[word-budget]: # (15)
