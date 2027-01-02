# Rules on a live world

A pack's rules ([domain rules](../../packages/domain/docs/rules.md), evaluated by the kernel's
`evaluateRules`, [kernel rules](../../packages/kernel/docs/rules.md)) react to a live world's
committed transitions on the native owner and PostgreSQL (issue 526). Each firing is recorded once on each line of a world's history ([undo](undo.md) starts another),
before its command is submitted, and its command commits as a fresh, attributed world command.

## The post-commit rule pass

After a world command commits, the space's owner schedules a rule pass beside the perception pass
(`scheduleRulePass`, `apps/runtime/src/cloudflare-adapters.ts`; `recordCommittedRuleFirings`,
`apps/runtime/src/rule-firings.ts`). Background passes, including those for overdue steps, wait
for the initiating act's answer. A preview step or an act that must live through played time
releases its rules before waiting for them to settle. Passes run one at a time per owner, as the world's system principal `system:world:<world>`.

For a live place, the owner keeps the state before the act and the complete committed events
separate from the player’s receipt. Before evaluation it applies the journal reader’s payload
rules and removes private visitor evidence from the starting state. The batch returns the rule sources, cursor and pending-work
status at its cut. With contiguous coverage the pass evaluates locally, then one statement checks
the line and cursor and records the result. Live rule commands, including those resumed from pending work, enter the same journal as
player acts. Once a command steps into memory the owner releases its lane. Acts can step during
the save and enter the next batch. The rule pass still awaits the receipt and settlement before
submitting another firing. A missing cut, failed pass or change of rule sources uses journal recovery. With no
rules or pending firings the batch itself advances coverage.

For a played wait the owner checks each proposed process step for triggers. The first possible
response ends the batch and gets its ordinary committed pass. PostgreSQL advances coverage over
the preceding quiet steps only at the checked cursor and authored rule cut, with no held group
or pending firing. The owner yields between saves and ends a save early for queued commands or reads.

A pass:

1. When the host allows rule commands, resumes the partition's pending firings, oldest first, at
   most 64. The page includes terminal receipts so the pass settles decided commands directly. Any other is submitted again, under the same request ID.
   A full page schedules another pass before the next transition is evaluated.
2. Reads the partition's rule pass cursor and the next committed command after it, one command per
   pass. The command's transition runs from the state at the cursor to that state with the
   command's kernel events applied. The owner keeps the state its last pass reached at the cursor it
   recorded, so the next pass starts there. A pass without it, the first after a restart or after
   another writer moved the cursor, replays to the cursor from the latest snapshot or the birth.
3. Evaluates the installed pack's rules over the transition, with the cooldowns the previous pass
   carried and the transition's depth. A rule command runs at its firing's depth. Work an advance
   finds due at its starting time inherits that time's deepest committed firing. Later groups and
   independent commands use their own causal depth, including when a continuation advances [time](../world-and-play.md#time).
   A perception rule reads what the pack's characters perceived of that command, a visitor's act
   included ([characters](../../packages/kernel/docs/characters.md)). A visitor's act that moves no world
   time evaluates only perception rules and, when it moved, lit or put out a thing, threshold rules on
   `thing.held` and `thing.burning`. Such a firing's trigger key ends with the act's command ID, as
   several acts can share one world time.
4. In one transaction, records each firing and moves the cursor past the command, carrying the new
   cooldowns and any unfinished group. A pass writes only if the cursor's sequence and carry still
   match what it read.
5. Submits each emitting firing's command in evaluation order, and settles the firing from the
   outcome.

A pass that moved the cursor short of the delivered command's events runs again at once. A pass that
fails or exceeds its 30 s deadline logs `rule_pass_failed`. Its cursor and pending firings stay, and
the next pass picks them up. A world without rules moves the cursor and records nothing.

When a simulation chunk stops midway through a group, the kernel holds its last time's event and
schedule triggers. The cursor stores the group and its next continuation receipt. The following
chunk resumes the group, so the rule's fan-out limit covers all triggers at that time. A chunk
without events can finish a held group. Event firings still cite the command that committed the
trigger event.

The pass follows `recordCommittedPerceptions` (`apps/runtime/src/perceptions.ts`). Its budget is the
perception pass's: one pass per committed command, each with that deadline.

## Firings

`clockgrove.rule_firings` holds one row per firing ID (`ruleFiringId`, kernel rules). A firing is
recorded as one of two kinds:

- **Emitting:** recorded `pending` with its command's request ID. It settles once, to `committed` or
  to `refused` with the refusal's code, from that command's receipt.
- **Suppressed:** recorded settled, with no command. The reason is `disabled`, `host-disabled`,
  `depth`, `fanout` or `cooldown`. A `condition-false` or `binding-failed` trace entry records nothing.

A row has the rule's ID and version, the trigger command (the committed command whose transition
fired the rule), the firing time and depth (the transition's depth plus one), and the trigger
(`{kind, key, firedAt}`; for a perception rule also `perceived: {characterId, eventId}`, `key` then
being the perception's ID). It also has the evidence (`{firingKey, outcome, eventIds, ordinal,
evaluation}`) and the intent (`{intentKey, commandType, commandVersion, command}`, with the command
payload as a canonical node for an emitting firing).

Only the world's system principal writes a firing, citing its trigger's committed receipt in the
same world and timeline. Settling cites the firing's own command's terminal receipt. The database
attack suite (`tests/database/authorization.sql`) proves both. `clockgrove.rule_pass_cursors` holds
one row per world partition. Only that principal moves it, and only forward.

## Rule commands

A firing's command is a trusted world command, `trusted:rule:<digest>`, where `<digest>` is the
firing ID's SHA-256. Every byte derives from the firing:

- A perception rule's command acts as its character, and its events' `causationId` is the event
  perceived, so why follows the act back to it (`perceivedCause`).
- The type and payload are the intent's (`ruleCommandPayload`).
- The attribution is `clockgrove:rule`, with the trigger command as immediate cause.
- No expected revision: it runs at the partition's state when submitted.

A retry sends the same bytes and finds the first attempt's receipt. A delivery of the same committed
transition twice, or an owner lost after a firing's command committed and before the firing settled,
ends with one firing row and one committed command.

The command takes the ordinary command path through the owner's lane (`submitRule`,
`apps/runtime/src/world-commands.ts`). The kernel validates it and refuses it exactly as anyone's. Its
events carry the firing's `ruleFiringId`. Rules never call a model.

## Inspect a firing

Send `POST /v1/runtime/rule-firings/read` with
`{version: 1, tenantId, worldId, timelineId, spaceId, ruleFiringId}`. Use the `ruleFiringId`
from a [journal event](living-yard-observation.md) with the journal's scope. The same response
links onward through the firing's `childFiringIds`.

The read needs committed participation in the requested scope, `runtime:world-inspect`, and
`operator_evidence` in the caller's privacy ceiling. It records a `rule-firing` inspector access
with the firing ID. An absent ID or one from another tenant, world, timeline or space gives
404 `rule_firing_not_found` within a scope the caller can inspect.

The result gives the rule's ID and version, its trigger and trigger command, firing time, depth,
disposition, reason, recorded intent, and its command's receipt when one exists. The receipt
result requires `public_scene`. Use the scoped journal for individual event links.

`evidence.evaluation` holds the original evaluation's declared bindings, condition expression
values, and budget with the prior firing time and candidate intent count when measured. Condition
paths start at `$`, and integers use decimal strings in typed values. If an execution control or
budget prevents the rule from reaching bindings or condition evaluation, the unreached field is
null.

A read returns up to 64 child firing IDs in ascending ID order from the firing's committed command.
If `after` is non-null, send it in the same request to get the next page. Pending and suppressed
firings can still be inspected. The SQL read has a 2 s deadline.

## Execution controls

Rule chains stop at each rule's `maxDepth`. The firing at the bound is recorded `suppressed` with
reason `depth`. In the fixture pack, `beacon.rain-rise` and `beacon.rain-fall` trigger each other:
four commands commit at depths 1 to 4, and both rules are suppressed at depth 5.

[Rule controls](runtime-world-commands.md#rule-controls) change execution for a named rule or all
rules in the world timeline. Each control commits a `RuleControlChanged` event. The pass reads the
latest world and rule settings at the transition's journal position, including changes from other
partitions. A world-wide disable takes precedence over individual settings. Enabling the world
restores each rule's own setting. All settings start enabled.

`RULE_EXECUTION` (`on` by default) applies to the entire host. With `off`, matching triggers
record `suppressed: host-disabled`, and pending commands wait until a host allows execution.
With `on`, disabled world or rule triggers record `suppressed: disabled`. Suppressed triggers do
not change cooldowns. The pass reads the journal in order, so a new world setting affects later
transitions. A pending firing already recorded can still settle. Invalid host settings fail the pass.


## Authored schedules

A preview author updates a schedule by its exact installed or branch-created rule ID and its single declared command
type and version. The edit replaces the period and offset. Its signed bindings, condition, intent
payload, cooldown, depth and fanout still apply. Removing the schedule stops subsequent firings.
The journal keeps earlier firings and their original receipts. A removed or independently rewritten
declaration requires a new rule edit.

Changeset v1 creates a schedule by cloning the unique installed signed schedule with one intent
matching its command type and version. Only its ID, period and offset change; bindings, condition,
intent payload, cooldown and budget remain signed. An absent or ambiguous template, or an existing
rule ID, is refused. Branch-created schedules can be retimed and removed using the same ID.
Admission resolves recorded branch identities; execution rechecks the latest declaration under the
journal lock against the installed signature, allowing only ID and cadence changes.

## Ecology window measurements

`readEcologyMeasurements` samples one partition at an exact committed sequence using
verified journal replay. The caller supplies its existing scoped authorization and
pack hash. It adds no writes or grants. The simulation window is exclusive of its
start and inclusive of the replayed state time; it must have positive duration.
Later journal entries and retries do not change a previously sampled cut.
`readEcologyCut` also returns the cut it verified. A later read that passes that cut
back, for the same scope, reader and pack, checks that the cut's last event is unchanged
and then validates and replays only the events after it. When the window starts at or
after every event through the cut, the event counts also read only the newer events, so
a daily read costs that day's events rather than the whole history. Only a cut the
reader returned is accepted. Events before the cut are not read again: the runtime role
cannot update or delete journal rows, but a role that can (owner, migrator, admin) could
change them unseen, and only a read without a cut would refuse that.

Population counts living needs actors, excluding lifecycle deaths. Food availability
sums food resource quantities, including closed-world stores. Average unmet needs
is the integer mean of hunger and wetness, plus thirst where declared, over living
needs actors. Shelter use is the fraction physically covered by an active stationary
shelter, in integer basis points. Empty actor populations have zero mean and shelter
use. Event volume counts journal events in the window through the requested cut;
storage growth counts their canonical `event_bytes`, excluding indexes and other
tables. Unsafe integer results are refused.

The sampler intentionally returns no model-call or dormant-activation measurement.
A host must supply authoritative operational counters before calling the complete
SDK envelope evaluator; absence must never silently become zero. This reader alone
does not schedule sampling, evaluate envelopes or execute interventions.

## Incomplete ecology analysis

`readEcologyInterventionReport` is an explicit runtime read API. It accepts a caller-supplied
analysis declaration, validates it with the SDK, and requires the sampled simulation duration to
equal its `windowMs`. The report includes that declaration and the partition, pack hash and journal
cut used for physical replay. The declaration is not asserted to be the installed pack policy.
There is no automatic sampling on command submission.

The report compares the six available physical/journal measurements with their declared bounds and
returns `physicalStatus: inside` or `outside`. It reads named and world-wide rule controls at the
same journal cut. A disabled control remains an outside violation with `control: disabled`.
An enabled declared control is `unavailable`; an omitted control is `undeclared`.

The overall status is always `incomplete`, with `modelCalls` and `dormantActivations` explicitly
missing and `commands: []`. This API does not invoke the complete SDK evaluator or dispatch a
corrective command. It does not manufacture zero from an empty RLS-filtered operational query.
Actor activation rows are private to their own principal and have wall-time admission timestamps,
not immutable simulation cuts. Usage reads additionally require `runtime:world-inspect` and
`operator_evidence`; their nullable world times cannot establish a historical partition cut.
`runtime:world-operate` alone supplies neither a complete operational history nor that mapping.

## Explicit physical intervention pass

`PostgreSqlCommandOwner.runEcologyInterventions` is an embedding host API, with no public transport
or recurring sampling job. It resolves the ready world system principal and owner fence, loads the
installed ecology policy and verifies its pack hash against a caller-selected immutable sampling
window. Each independently proven physical breach trips its declared enabled rule control through
a trusted internal `EcologyIntervention` command applying the existing `DisableRule` intent.

The command bytes retain the installed pack hash, simulation window, journal cut and literal breach
measurements and bounds. Its stable identity derives from those bytes and scope. Existing journal
receipts, authority decisions and `RuleControlChanged` events commit together; retrying the same
window finds the stored outcome. Replay reads control events and never repeats interventions.
At most six distinct physical controls can be submitted per explicit window. No resource correction
or operational-history access is introduced.

The pass retains the read report's incomplete operational status. Missing model-call and dormant
activation measurements never become zero or authorize operational controls. Physical violations
remain outside even with a disabled control; no command is submitted for that control. The original
caller-supplied analysis API remains read-only and cannot authorize interventions.

## Physical rule replay

The rule owner uses `clockgrove.rule_replay_positions`, a database-enforced projection, under
its unchanged `public_scene` ceiling. The reader requires the exact world's system principal
and tenant, world, timeline and partition scope. Every position exposes its sequence, event ID
and kind. Only public physical kernel kinds expose payload and command metadata used by rule
evaluation, and who lit or put out what (`visitor.sense`), a fact of the thing; other positions expose no payload, author or text. Contiguity includes these
markers; a missing position still fails closed. Where a character's rule may wait on a perception,
rule evaluation reads `clockgrove.perception_replay_positions` instead: the same positions, plus the
payload of `public_scene` visitor media, sounds and room speech (say, emote, a whisper to a character)
that characters perceive. A whisper to a persona stays a position there, and so does what a visitor
found. Only recovery reads `clockgrove.recovery_replay_positions`, which adds what visitors found: the
state it compares by hash holds it.

This repairs a general engine defect: private entries formerly broke the rule owner's range
read with `sequence-gap`, leaving rules unsettled. The public showcase authoring journey
reproduced `503 world_catching_up` on the untouched base.
