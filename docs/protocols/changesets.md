# World changesets

Types: `packages/contracts/src/changesets.ts`. Validator: `packages/domain/src/changesets/`.
Tests: `pnpm test:authoring`. See [promotion](promotion.md).

`validateWorldChangeset(value, input)` normalizes and hashes changesets or returns
typed refusals at offending paths. Admission and application use that plan.

## Schema (v1)

`CHANGESET_SCHEMA_VERSION` is `1`. A changeset has these fields; others are refused at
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

IDs are unique within each list. Other text is limited to 1,000 characters. Owner limits allow
256 operations and 256 KiB of UTF-8 `canonicalSerialize` input.

### Operations

Operations carry an `opId` and `action`. Create, update and remove name a target from the table.
A create supplies its new `id` and a lower-kebab `symbol` or `null`. Update and remove use
an ID reference. Creates and updates supply the listed fields.

| Target | Fields |
| --- | --- |
| `entity` | `archetypeId` (pack catalog), `spaceId` (space ref), `locationId` (entity ref or `null`) |
| `component` | `entityId` (entity ref), `componentType`, `componentVersion` (`type@version` in the pack catalog), `value` (plain data, nesting ≤ 16) |
| `relationship` | `kind` (pack catalog), `fromId`, `toId` (entity refs) |
| `rule` | `rule`: a `RuleDefinition` v1, validated by `validateRuleDefinition` against the command catalog; the operation's ID is the rule's `id` |
| `schedule` | `everyMs` (bigint 1..2^53), `offsetMs` (bigint, below `everyMs`), `commandType`, `commandVersion` ([signed schedule](rules.md#authored-schedules)); create clones one unambiguous installed signed template |
| `space` | `region`: a spatial region parsed by `parseSpatialRegion`; the operation's ID is its `regionId` |
| `portal` | `fromSpaceId`, `toSpaceId` (space refs) |
| `asset-binding` | `subjectId` (entity ref), `assetId` (pack catalog) |
| `policy-reference` | `policyRef` (`name@version` in the pack catalog); the ID is the policy slot, such as `lifecycle.successor` |

Two more actions take no target:

- `move` `{entityId, toSpaceId, toLocationId (entity ref or null), occupancy: "carry" | "evict" | null}`.
- `seed` `{kind: "resource", entityId, quantity (bigint 1..2^53)}` or
  `{kind: "environment", field: "weather.rainIntensity", value (0..10,000)}`.

A reference is `{id}`, an object in the base or created by this changeset, or `{symbol}`, a create in
this changeset of the expected kind. Schedule references also resolve recorded branch-created
identities; their latest signed declaration is rechecked during command execution.

### Never in a changeset

Key checks lowercase and strip underscores, hyphens, periods and spaces at every depth.
`sql`, `code`, `script`, `prompt` and `query` return `forbidden_content`. Keys `authorization`,
`credential(s)`, `passwd` and suffixes `apikey`, `accesskey`, `privatekey`, `secretkey`,
`password`, `secret`, `token` return `credential`. String rules return `prompt_rule`. Each
refusal suppresses further errors under its path.

Before validation, canonical data checks accept records, dense arrays, strings, booleans, bigints
and safe integers. Nesting beyond 64 returns `out_of_range`; other types return `invalid_type`.
Paths address fields with `.field` and entries with `[i]`.

## Validation against a base

Validation takes `{world, heads, pack, commands, commandEffects, recordedScheduleIds?}`: the base partition's
`WorldState`, current timeline heads, `ChangesetPackCatalog`, the `{type, version}[]` command
catalog shared with `validateRuleDefinition`, and `ChangesetCommandEffect[]`. The optional recorded
schedule IDs come from scoped journal reads and supplement references without changing create
checks against the frozen catalog. A head vector
missing the world's partition and revision is a caller error and throws.

- **Base.** The timeline and head vector must match exactly. A mismatch returns `base_mismatch`
  at `changeset.base.timelineId` or `changeset.base.heads`. Each validation uses its declared base.
- **References.** The world supplies entities, projected components, regions, entity spaces, portals
  and authored bindings. The pack supplies component declarations, relationships, rules, schedules,
  asset bindings and policy slots. Existing IDs return `already_exists` on create. Unknown IDs and
  symbols return `unknown_reference` and `unknown_symbol`. Duplicate IDs or symbols return
  `duplicate_id`, including at the second same-target create, update or remove. Geofence
  regions and geofence/threshold subjects must exist. A space's final `region.parent` must
  reference the final region ID and version (`unknown_reference` at `.region.parent.regionId` or
  `.version`). A parent cycle yields `invalid_region` at `.region.parent`.
- **Removal.** Referencing a removed object in another operation, including updates, moves and rule
  triggers, yields `removed_reference` at that reference. After all changes, an occupied entity
  or a space still referenced by an entity, region parent or portal endpoint yields
  `still_referenced` at the remove's `.id`.
- **Placement.** Occupancy uses `locationId` after applying creates, moves and removals. Moving an
  occupied entity or moving into an occupied location requires an explicit `occupancy` choice
  (`occupancy_required` at `.occupancy`). Creating into an occupied location returns
  `occupancy_required` at `.locationId`; create elsewhere, then move. Only moves can change
  `spaceId` or `locationId` (`placement_by_update` at the changed field). A second move of one
  entity returns `duplicate_id` at `.entityId`. `parseSpatialRegion` reports `invalid_region` at
  the invalid path.
- **Rules.** `validateRuleDefinition` yields `invalid_rule` at its path with its code in the
  message. Among created and updated rules, one reaches another when its command's declared
  effects emit the other's event, move objects while the other has a geofence trigger, or change
  the other's threshold quantity.
  Undeclared effects cause nothing. Cycles, including self-loops, yield `rule_cycle` at the first
  rule in canonical order regardless of budget.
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

Refusals: one per top-level field and operation (its first problem),
then the cross-operation checks. Codes are `CHANGESET_REFUSAL_CODES`.

## Result

`{status: "refused", refusals: [{code, path, message}]}`, or the normalized changeset with
`status: "needs_answers"` (some question has `answer: null`; `unanswered` lists their IDs) or
`"applicable"` (every question answered). Results are deeply frozen, including nested rules and
regions.

## Normalization and hash

Normalization resolves each `{symbol}` to its created `{id}` and validates rules and regions.
Identity sorts operations by action (`create`, `update`, `move`, `seed`, `remove`), target
in table order, UTF-16 subject ID, then `opId`. Execution follows dependencies. Other lists
retain authored order.

`changesetHash` is `sha256:` and the lowercase hex SHA-256 of the UTF-8 bytes of
`canonicalSerialize({schemaVersion: 1, changeset})` over the normalized changeset, using the pure
SHA-256 in `packages/domain/src/sha256.ts`. Identical input gives identical output.

## Fixtures

`packages/domain/test/changesets/fixtures.ts` covers ponds, street geofences, occupied-den refusal
and carry, unanswered and answered succession, and cyclic rules. Regenerate and review
`packages/domain/test/goldens/changesets/` with `env UPDATE_GOLDENS=1 pnpm test:authoring`.

## Preview application records

Admission checks the author's current live-parent membership and the routed heads against the
immutable fork manifest. Its decision records the changeset and manifest hashes, ordered
operation and command IDs, grants and payload hashes. Denials are recorded even when the author
cannot read the private fork. Each changeset ID belongs to one author on one branch. Retries
use its original declaration and journal receipts.

The dispatcher checks command identity and payload under the journal transaction's lock and
requires committed receipts for all preceding operations. Retirement removes declarations and
operation references with their fork manifest.

An application is `applying` until every command commits, then `ready`. Empty plans are ready.
Any rejected or failed command makes it `apply_failed`. A fresh advance on a branch with any
failed or pending application returns `branch_apply_failed` or `branch_apply_pending`. An exact
retry of an earlier command returns its original receipt.

### Preview operations

A seed transfers its quantity from the policy’s finite `previewSeedStock` donor (e.g. `{"water":"fixture.household-water"}`). Exchanges require a carried crossing or named donor. Both holders must be active and their resource kinds must match. Missing declarations or insufficient stock reject the command. `resource.transferred` records author, donor and recipient.

New entities use pinned archetypes and traits. An explicit location supplies its pose. Otherwise
placement uses the circle center, rectangle or box minimum, or first polygon vertex. Resource
holders start empty. Retyping retains pose, location, needs, and existing stock. Transfer stock
before changing its kind. Removing an unoccupied, non-actor entity uses ordinary retirement.
Bindings update or remove by ID. Asset IDs require a retained or complete historical list matching the installed manifest digest.

The signed structural catalog defines link kinds. `POST /v1/runtime/structural-relationships` returns links when both endpoints appear in the caller’s current scene.

Editable components include shelter, weather exposure, conversation mode, resource and containment.
Resource edits preserve stock and its kind while nonempty. Container edits preserve parent and
capacity for current children. Moving contents uses ordinary containment commands. An installed instance
uses `objectId/componentType@1`; a created instance keeps its changeset ID. Edits retain the host
and explicit state across archetype changes. Cover edits settle prior exposure and reconcile
occupants. Conversation grants still govern Talk.

Portal endpoints name regions or single-root spaces. A new host requires one installed portal
archetype and starts closed. Updating endpoints retains the current status. Removing a portal
leaves its host. Neither operation can interrupt a traversal.

A move carries the shelter's occupants together or evicts them at their previous poses. Carry
preserves offsets within a frame. Occupants crossing frames arrive at the destination pose. Eviction
also frees an occupied destination. A geofence compares committed before/after poses, including
those of carried occupants.

The `lifecycle.successor` slot accepts installed `clockgrove.lifecycle-successor-policy` documents
with a named `rule`. Creating a reference enables succession when the pack has none. Removing
it disables future intents. Deaths retain the rule or disabled status in force at death.

## Authoring workflow transition semantics

`packages/application/src/authoring-workflow.ts` defines the provider-neutral transition
reducer. This foundation is a pure semantic API: it does not register a durable workflow,
execute a step, authorize an event, archive a branch or replace the runtime's current shell.
Durable storage, runtime orchestration and native crash/restart qualification are subsequent
parts of issue #535.

A requested value starts at revision zero. Each accepted event returns a new immutable snapshot
and one transition record containing source, destination, revision, supplied wall time, effective
event and cumulative evidence. Refusals leave the prior snapshot untouched. The API consumes trusted domain snapshots and wall times. A stored-input decoder must validate
state evidence, nonnegative times and wait deadlines before calling it. The caller must
persist the transition with revision fencing; returned values alone establish no durable fact.

| State | Event | Next state |
| --- | --- | --- |
| `requested` | `start` (hand-authored only) | `compiling` |
| `compiling` | `compiled` | `clarification_wait` if answers needed; otherwise `validating` |
| `clarification_wait` | authorized `answers` | `validating` |
| `validating` | `validated` | `preview_creating` |
| `preview_creating` | `preview_created` | `preview_applying` |
| `preview_applying` | `preview_applied` | `preview_ready` |
| `preview_ready` | `comparison_ready` | `review_wait` |
| `review_wait` | authorized `review` | `rebasing` on acceptance; `rejected` otherwise |
| `rebasing` | `rebased` | `promotion_wait` for an explicitly ready preparation; `conflicted` for an irreconcilable result |
| `promotion_wait` | authorized `confirmation` | `promoting` |
| `promoting` | `promoted` | `completed` |

Compilation records the supplied hand-authored changeset hash; no model is called. Evidence
retains separate answer, review and confirmation decision IDs, the branch ID and manifest hash, comparison hash, rebased hash and conflicts, and ordered
preview and promotion receipt IDs. Human-event authority decisions are referenced by ID; the
transition history must retain each record even when the current snapshot has a later decision.

Answerable rebase conflicts remain evidence in `promotion_wait`; conflict count alone does not
choose the terminal outcome. The authoritative preparation supplies an explicit ready or
irreconcilable result.

Each human wait has a deadline seven days after entry (owner decision, issue #535). Before it,
only the matching decision resumes progress. At or after it, the next event settles `expired`
with effective event `expire`, including when a late answer arrives. Early expiry and backwards
wall time are refused. The transaction owner is responsible for authorization and expiry wakeup.

`reject` is allowed in `compiling` and `validating`; `fail` and `cancel` are allowed in every
non-terminal state except that `promoting` requires reconciliation. A cancellation there needs
an explicit outcome established under serialization with the promotion transaction: committed
receipts produce `completed`; a proven untouched live timeline produces `cancelled`. A failure there likewise requires reconciled committed receipts (`completed`) or a proven
untouched outcome (`failed`); a failure without reconciliation is refused, since it may hide
a committed promotion whose response was lost. These internal outcomes are not accepted directly from an unauthenticated client.
Required archival and cleanup must finish before the persistence owner acknowledges terminal
settlement. Terminal states (`completed`, `rejected`, `cancelled`, `failed`, `expired`,
`conflicted`) refuse every subsequent event.
