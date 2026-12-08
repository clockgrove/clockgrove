# World changesets

Types: `packages/contracts/src/changesets.ts`. Validator: `packages/domain/src/changesets/`.
Tests: `pnpm test:authoring`.

A world change is data, never code or prose. A `WorldChangeset` names its base, intent,
assumptions, open questions and typed operations by ID and symbolic reference. The pure
`validateWorldChangeset(value, input)` accepts it against a base, normalized and hashed, or refuses
every problem with a typed code at its path. It writes nothing; nothing applies or stores a
changeset yet.

## Schema (v1)

`CHANGESET_SCHEMA_VERSION` is `1`. A changeset has exactly these fields; any other is refused at
its path (`changeset.<field>`, code `unknown_field`), a missing one with `missing_field`.

| Field | Shape |
| --- | --- |
| `changesetId` | identifier (≤ 128 characters, no whitespace) |
| `source` | `{kind: "hand-authored" \| "compiler", authorRef}` |
| `base` | `{timelineId, heads: [{partitionId, revision: bigint}]}`, 1..64 heads strictly ordered by partition ID (UTF-16) |
| `intentSummary` | text ≤ 2,000 characters |
| `assumptions` | ≤ 64 `{id, text}` |
| `questions` | ≤ 64 `{id, text, options: [{id, label}] (2..16), answer: null \| {optionId, note: text \| null}}` |
| `operations` | ≤ 256 operations (below) |
| `requiredGrants` | ≤ 64 `{grant}` |
| `expectedEffects` | ≤ 64 `{id, summary, operationIds: [opId]}` |
| `risks` | ≤ 64 `{id, level: "low" \| "medium" \| "high", summary}` |
| `compiler` | `{name, version}` |

IDs within each list are unique. Other texts are at most 1,000 characters. A changeset is at most
256 KiB: the UTF-8 length of the domain's `canonicalSerialize` of the input. The 256-operation and
256 KiB limits are owner decisions.

### Operations

Every operation has an `opId` and an `action`. `create`, `update` and `remove` name a `target`:
`entity`, `component`, `relationship`, `rule`, `schedule`, `space`, `portal`, `asset-binding` or
`policy-reference`. A create carries its new `id` and a `symbol` (a lower-kebab local name, or
`null`); update and remove carry `id` as a reference. Create and update carry the target's fields:

| Target | Fields |
| --- | --- |
| `entity` | `archetypeId` (pack catalog), `spaceId` (space ref), `locationId` (entity ref or `null`) |
| `component` | `entityId` (entity ref), `componentType`, `componentVersion` (`type@version` in the pack catalog), `value` (plain data, nesting ≤ 16) |
| `relationship` | `kind` (pack catalog), `fromId`, `toId` (entity refs) |
| `rule` | `rule`: a `RuleDefinition` v1, validated by `validateRuleDefinition` against the command catalog; the operation's ID is the rule's `id` |
| `schedule` | `everyMs` (bigint 1..2^53), `offsetMs` (bigint, below `everyMs`), `commandType`, `commandVersion` (command catalog) |
| `space` | `region`: a spatial region parsed by `parseSpatialRegion`; the operation's ID is its `regionId` |
| `portal` | `fromSpaceId`, `toSpaceId` (space refs) |
| `asset-binding` | `subjectId` (entity ref), `assetId` (pack catalog) |
| `policy-reference` | `policyRef` (`name@version` in the pack catalog); the ID is the policy slot, such as `lifecycle.successor` |

Two more actions take no target:

- `move` `{entityId, toSpaceId, toLocationId (entity ref or null), occupancy: "carry" | "evict" | null}`.
- `seed` `{kind: "resource", entityId, quantity (bigint 1..2^53)}` or
  `{kind: "environment", field: "weather.rainIntensity", value (0..10,000)}`.

A reference is `{id}`, an object in the base or created by this changeset, or `{symbol}`, a create in
this changeset of the expected kind.

### Never in a changeset

Raw SQL, code, scripts, prompts and credentials. Keys compare lower-cased with `_`, `-`, `.` and
spaces removed (`private_key` is `privatekey`). A key `sql`, `code`, `script`, `prompt` or `query`
anywhere, component values included, is refused with `forbidden_content`. A key `authorization`,
`credential(s)` or `passwd`, or one ending in `apikey`, `accesskey`, `privatekey`, `secretkey`,
`password`, `secret` or `token` (`accessToken`, `client_secret`), is refused with `credential`. A
rule given as a string is `prompt_rule`. Each is reported once at its own path; other refusals
beneath it are dropped.

The input must be canonical plain data (records, dense arrays, strings, booleans, bigints and safe
integers) nested at most 64 deep: a deeper value is `out_of_range`, anything else `invalid_type`,
at its path, before any other check. Paths name record fields with `.field` and array entries with
`[i]` throughout.

## Validation against a base

The input is `{world, heads, pack, commands, commandEffects}`: the base partition's `WorldState`,
the timeline's current head vector (it must contain the world's partition and revision, else the
validator throws: that is a caller defect), the pack catalog (`ChangesetPackCatalog`), the command
catalog (`{type, version}[]`, the same shape `validateRuleDefinition` takes) and what each command
may cause (`ChangesetCommandEffect[]`).

- **Base.** `base.timelineId` must equal the world's timeline and `base.heads` the current head
  vector exactly; otherwise `base_mismatch` at `changeset.base.timelineId` or
  `changeset.base.heads`. A changeset is never re-resolved against another head.
- **References.** Base objects come from the world (entities by `objectId`; spaces from
  `spatialRegions` and entity `spaceId`s; portals are entities carrying `portal`) and from the pack
  catalog's installed lists (components, relationships, rules, schedules, asset bindings, policy
  slots). A create of an existing ID is `already_exists`; an unknown `{id}` is `unknown_reference`, an
  unknown `{symbol}` is `unknown_symbol`; a duplicate `opId`, `symbol` or created ID is
  `duplicate_id`. A changeset defines each object at most once: a second create, update or remove
  of the same object (an update or remove of one it creates included) is `duplicate_id` at that
  operation's `.id`. A rule's geofence `regionId` and a geofence or threshold `objectId` must name a
  known space or entity. A created or updated space's `region.parent` must name a region as the
  changeset leaves the regions, at that region's version (`unknown_reference` at
  `.region.parent.regionId` or `.version`), and never close a parent cycle (`invalid_region` at
  `.region.parent`).
- **Removed objects.** Nothing else in a changeset may name an object it removes (a reference, an
  update, a move, a rule trigger's `regionId` or `objectId`): `removed_reference` at the referencing
  path. Removing an entity that some entity still occupies, or a space that an entity, a region's
  `parent` or a portal endpoint still names, once the changeset's creates, updates, moves and
  removes are taken (an updated space or portal is checked as its one update defines it), is
  `still_referenced` at the remove's `.id`.
- **Spatial.** Placement is where each entity is once the changeset's creates, moves and removes
  are taken, so occupancy the changeset itself creates counts. An entity is occupied when another
  entity's `locationId` names it. Moving an occupied entity (an occupied den), or into an occupied
  `toLocationId`, with `occupancy: null` is `occupancy_required` at the operation's `.occupancy`;
  creating an entity into an occupied `locationId` is `occupancy_required` at its `.locationId`
  (create it elsewhere and move it with a choice). An entity `update` keeps its `spaceId` and
  `locationId`: changing either is `placement_by_update` at that field, since only `move` carries
  the occupancy choice. An entity is moved at most once per changeset (`duplicate_id` at
  `.entityId`). Regions are checked by `parseSpatialRegion` (`invalid_region` at its path).
- **Rules.** `validateRuleDefinition` refusals become `invalid_rule` at the rule validator's path,
  with its code in the message. Then a static cycle check runs across the changeset's own created and
  updated rules: rule A reaches rule B when one of A's intent commands, per `commandEffects`, emits
  B's event trigger, moves objects (B has a geofence trigger) or changes B's threshold quantity. A
  command without declared effects causes nothing. Any cycle, a self-loop included, is refused with
  `rule_cycle` at the first rule on it in canonical order; it is never budgeted.
- **Grants.** Each operation needs one grant (`CHANGESET_GRANTS`: `world.author.entities` for
  entities, components, relationships and moves; `.rules`; `.schedules`; `.spaces` for spaces and
  portals; `.assets`; `.policies`; `.resources` for seeds). `requiredGrants` lists exactly the needed
  set: `grant_missing` at the first operation needing an undeclared grant, `grant_unneeded` or
  `grant_unknown` at the grant.
- **Budgets.** The 256-operation (`too_many_operations`) and 256 KiB (`too_large`) limits, each
  rule's own `budget` and node and nesting bounds through `validateRuleDefinition`, and the bounds
  above (`out_of_range`).
- **Questions.** An answer names one of the question's option IDs. A string answer or a note without
  an option is `question_free_text`; an option not offered is `question_unknown_option`.
- `expectedEffects[].operationIds` must name operations (`unknown_reference`).

Refusals are collected: one per top-level field and one per operation (the first problem in it),
then the cross-operation checks. Codes are `CHANGESET_REFUSAL_CODES`.

## Result

`{status: "refused", refusals: [{code, path, message}]}`, or the normalized changeset with
`status: "needs_answers"` (some question has `answer: null`; `unanswered` lists their IDs) or
`"applicable"` (every question answered). A changeset with an unanswered question is never
`applicable`. Results are deeply frozen, nested parts of parsed rules and regions included.

## Normalization and hash

Normalization resolves every `{symbol}` to `{id}` of its create, replaces rules and regions by their
validated forms, and sorts operations canonically: action (`create`, `update`, `move`, `seed`,
`remove`), then target in the order listed above, then subject ID (UTF-16), then `opId`. The
canonical order is an identity order, not an apply order. Other lists keep their authored order.

`changesetHash` is `sha256:` and the lowercase hex SHA-256 of the UTF-8 bytes of
`canonicalSerialize({schemaVersion: 1, changeset})` over the normalized changeset, using the pure
SHA-256 in `packages/domain/src/sha256.ts`. The same input gives byte-identical output.

## Fixtures

`packages/domain/test/changesets/fixtures.ts` holds hand-authored changesets: add a pond; a
street-safety geofence rule; move an occupied den, refused and then carried; change the
death-successor policy, unanswered and answered; two mutually triggering rules, refused by the
cycle check. Their goldens are in `packages/domain/test/goldens/changesets/`. Regenerate them with
`env UPDATE_GOLDENS=1 pnpm test:authoring` and review the diff.

## Preview application records

Admission rechecks the author's active world membership on the live parent and compares the
changeset's routed partition heads with the immutable fork manifest. The allowing decision records
the changeset and manifest hashes, ordered operation and command IDs, operation grants and payload
hashes. Each changeset ID belongs to one author on one branch. A retry uses the original
declaration and its journal receipts. A refused author receives a recorded denial even when the
private fork cannot be opened for compilation.

The branch dispatcher verifies the next command's identity and payload under a lock held through
the journal transaction. Every earlier operation must have a committed receipt. An admitted plan
with outstanding commands is `applying`. A rejected or failed command makes it `apply_failed`.
When every command has committed, including the empty plan, it is `ready`. Retirement removes
the declaration and its operation references with their fork manifest.

A preview can advance only after every admitted operation on that branch has a committed
receipt. A new advance during an application returns `branch_apply_pending`. Once an operation
has failed, a new advance returns `branch_apply_failed`. Earlier committed commands still return
their original receipts. The author's application read separates its own `status` from the
whole preview's `branchStatus`. A previously successful edit can be inspected after another
edit fails, while a comparison of the preview reports the branch failure.
