# Scenarios

`runScenario({ artifact, source, scenario }, { sha256 })` runs a declarative scenario document against a
built pack artifact. It is pure and total: no clock, randomness or I/O. It resolves to
`{ ok: true, value: { bundle, bytes } }` or `{ ok: false, error: { code, path, message } }`. The bundle is
deeply frozen, `bytes` is the kernel `canonicalBytes(bundle)`, and `bundle.bundleHash` is the SHA-256 of the
canonical bytes of the bundle without that field. Refusal codes are in [Refusal codes](refusal-codes.md).

The pack is seeded with `seedGenesis` (its refusals pass through unchanged), then each plan runs against the
kernel from the genesis state. The native executor checks the world invariants before every
accepted result, including per-holder resource accounting and closed-world cause validation.
Results supplied by an external driver can combine overdue catch-up and a client command.
`checkWorldTransitionInvariants` independently checks every command-independent invariant in that
registry before recording; each native command still checks its own command-specific authority and
payload. An inconsistent result is refused as `RESOURCE_CAUSE_INVARIANT`; the same check runs
in full and summarised recordings, so reference scenarios and long runs cover every transition.
Runtime identifiers, durations, peak memory, wall-clock values and host paths
are never part of the bundle.

## Scenario document

Required: `kind` (`"clockgrove.scenario"`), `schemaVersion` (`1`), `name`, `pack` (`{ id, version }`, which
must equal the artifact's), `steps`. Optional: `variants`, `equivalences`, `perception`, `learning`, `rules`, `assertions`,
`recording` (`"full"` or `"summarised"`, see [Summarised recording](#summarised-recording); any other value
is `MALFORMED_INPUT` at `scenario.recording`). Unknown fields are refused. A document without `recording`
records in full and decodes, and therefore bundles, exactly as before the field existed.

Bounds (`SCENARIO_LIMITS`): 256 steps per plan, 8 variants, 16 equivalences, 64 assertions, 4096 kernel
chunks per advance, a maximum input/event budget of 100000, and nesting depth 32 for supplied data.
Exceeding one is `SCENARIO_BOUND_EXCEEDED`. The step, variant, equivalence and assertion bounds are
checked while decoding; the chunk bound is checked while running: a live advance that would need more than
4096 chunks refuses at `scenario.steps[<n>].stepMs`, and a step whose kernel continuation chain exceeds
4096 calls (a small `maxInputs`/`maxEvents` over a long span) refuses at the step (`...maxInputs` for an
advance).

## Steps

Every step has a unique `key` within its plan.

- `command`: `{ kind, key, type, version, payload, via? }`. `type` must be in the kernel command catalogue
  (otherwise `UNCATALOGUED_COMMAND`); `world.advance` is catalogued but refused as `INVALID_STEP` (use
  `advance`). `payload.schemaVersion` is added when absent. See [Capability steps](#capability-steps) for
  `via`.
- `advance`: `{ kind, key, to, mode, stepMs?, maxInputs?, maxEvents? }`. `mode` is `live` (chunks of
  `stepMs`, required) or `fast-forward` (one kernel call, continued until complete; `stepMs` is refused).
  `maxInputs` defaults to 1024 and `maxEvents` to 4096 (each at most 100000). `to` must be strictly greater
  than the previous advance target in the same plan (`INVALID_STEP` otherwise) and must not precede the
  current simulation time.
- `retry`: `{ kind, key, of }` resubmits the earlier command `of` unchanged. The kernel outcome
  (accepted, or refused with code and path) is recorded.
- `restart`: `{ kind, key }` round-trips state, schedules, random state, cooldowns, held rule groups and the rule firings already run at the current time
  through canonical bytes and records the byte length, bytes hash and state hashes before and after.

### Capability steps

`via: { actor, capability }` submits the command through an actor's capability binding: `actor` is a pack
actor id and `capability` is the binding as `id@version` (otherwise `INVALID_STEP` at `...via.capability`).
A step without `via` decodes, runs and bundles exactly as before the field existed. The pack decides with the
world-pack SDK's pure `checkCapabilityCommand` ([collections](../../world-pack-sdk/docs/collections.md)):
the command is accepted only when the actor holds that binding and the bound capability declares the
command's type and version.

- Accepted: the command runs, and its kernel attribution is `effectiveActorId: <actor>`, `initiatorId:
  "simulator-scenario"` (every other command keeps `effectiveActorId: "simulator-scenario"`). The command
  record carries `via: { actorId, id, version }` and `capability: { actorId, id, version, kind }`.
- Refused: the kernel is not called and nothing changes. The record carries the same `via`, `capability:
  null` and the outcome `{ status: "refused", code, path, calls: 0, events: 0 }`, with `code`
  `CAPABILITY_NOT_HELD` at `...via.capability` or `CAPABILITY_COMMAND_UNDECLARED` at `...type`. These are
  recorded outcomes, never `runScenario` refusals.

A `retry` of a capability step repeats its verdict.

Command ids are derived deterministically from the pack identity and the stream name
`scenario:<scenario name>:<step key>` (`<step key>:<chunk>` for advances, and `<step key>:<chunk>:<part>`
for the second and later parts of a stopped advance, below); the plan name is not part of the
id, so a variant step with the same key as a main step gets the same command id. Unknown step kinds are
`UNKNOWN_STEP_KIND`.

## Kernel driver

`ports.driver` (optional) is `(run) => ({ call, restart? })`, one driver per plan, by run name (`main`
and each variant). Each kernel call of that plan goes to `call(input, context?)` instead of the pure kernel; it
returns the kernel outcome, or `undefined` when the call was answered from a stored outcome (recorded
as `{ status: "stored", calls: 0, events: 0 }`; nothing changes). `restart()` runs at each `restart`
step after the snapshot round trip. A rule firing's command, and each continuation of it, comes with
`context` `{ ruleFiringId }`, the firing's ID, for the driver to put on the command's event drafts (the
Journal's `ruleFiringId`); other calls come without it. A driver that calls the pure kernel leaves the bundle
byte-identical. The Journal parity harness (`apps/runtime/test/journal-parity.ts`) uses it to run the
same plans through the world-command use cases against PostgreSQL. A driver that is not a function is
`MALFORMED_INPUT` at `ports.driver`.

## Variants

`variants` is a list of `{ name, steps }` plans run from the same genesis state. The main plan is named
`main`; variant names are unique and may not be `main`.

## Equivalences

`{ id, left, right, fields, eventTypes?, ignoreEventTypes?, ignoreStatePaths? }` declares that two runs are
materially equivalent over `fields`: `events`, `eventCounts`, `finalState`, `decisions`, `rules`.
`eventTypes` keeps only those event types, `ignoreEventTypes` drops event types, `ignoreStatePaths` removes
state paths (for example `["revision"]`) before comparing. The bundle records the declaration, whether it
holds, and the differing fields. A divergent variant is recorded as `equivalent: false`.
The `events` view excludes integration bookkeeping, as the world event vocabulary declares it
(`worldEventDeclaration(type).integration`: `needs.changed`, `wellbeing.integrated`, `growth.integrated`,
`resource.weather-integrated` and `time.advanced`): those events vary with command boundaries. An
integration event whose declared quantities are not all zero stays material, so every nonzero
`resource.weather-integrated` collection or evaporation is kept, including one with a zero net change.
The `eventCounts` view leaves out the integration types for the same reason.
Both full and summarised equivalence use this material view; the journal, replay and native
invariant checks retain all events.

## Perception

`perception: { policy, modality?, modalities? }` supplies a kernel audience policy. For every perceivable
event, kernel `resolveAudience` is called and the reasons, perceptions and client-interest hash are
recorded (or the refusal, or `not-addressable`). Without it, `perception` is `[]`. The event's
`actorId` (who performed it) and `targetId` (what it was done to) are its type's declared roles
(`worldEventRole`); a role naming no object of the post-event state, such as the scenario's own
attribution, is `null`. So a `resource.consumed` names the food holder as target and its optional
`consumerId` (the eater) as actor; one without it, journaled before the field or by a
`resource.consume` command that names no `consumerId`, has no actor. The reference `differential-perception` scenario asserts
that the keeper, eating on arrival, is the perceived actor, and, through its version 3 policy's
`attention`, that `fixture.trash-can` misses the visitor's arrival as `inattentive`. Every
perception is resolved against the state after the command that journaled the event, so in a
fast-forward an actor's range is measured from where it stands when the whole advance ends: an
eater that walked on after eating is placed there, as a mover or a selector already is.

## Cognition

A pack whose `clockgrove.perception-policy` declares cognitive actors settles their cognition after
every kernel call the runner issues (each command, retry and advance chunk, and each continuation of
one), before the next call. That is the native rule whenever the post-commit pass keeps up. The call's
events fold, from the state before the call, through kernel `foldWorldCognition`, which is pure. Each
declared actor the audience resolver includes, or excludes as `inattentive`, gets a perception; a
salient one forms a `direct` episode (`SALIENCE_POLICY`), and an episode that is evidence revises the
owner's belief under the pack's `clockgrove.belief-policy`, or under the engine default when the pack
installs none ([beliefs](../../kernel/docs/beliefs.md)). The belief and revision IDs are scoped by the
run's world and timeline. The declared actors' `active` and `weakened` beliefs and their `direct`
episodes then become the next call's `learnedCognition` (`worldLearnedCognition`), beside the
scripted entries. A call that falls between a meal and a decision is what lets the meal change the
decision, so a fast-forward that covers both in one call decides without it.

A document may set `learning: "off"` (the only value it takes) to opt the scenario out of learning:
its declared actors still perceive and form episodes, but form no beliefs and get no learned input.
It is for documents that pin behaviour learning would change by design, such as the Wave 1 long
runs' small-step-vs-aggregate equivalence: an aggregate fast-forward is one call, so it never
learns between a meal and a later decision, while the small-step run does.

The same fold settles the declared actors' relationships under the pack's
`clockgrove.relationship-policy`, or the engine default when the pack installs none
([relationships](../../kernel/docs/relationships.md)). Each actor's own full-detail perception of
another actor's arrival (`presence`) or of another actor eating at the holder it is seeking food at
(`harm`) revises its edges toward that actor, and at the end of the call every known edge decays up
to the state's simulation time, under the call's command. Relationships are on by default and nothing
reads them: no decision, scorer or learned input changes. `learning: "off"` does not turn them off;
only the policy does. Between calls the runner keeps each edge's revisions from the last one before
the state's time on, all the fold can still need.

The run records `cognition: { perceptionPolicy, beliefPolicy, learning, relationshipPolicy, episodes,
beliefs, relationships }`: the three policy versions, `learning` (`off` when the policy or the
document turns it off), and each episode, belief revision and relationship revision in the order it
settled, as `{ call, eventId, payloadHash, ...payload }`. A call's relationship revisions come in
perception order, then its end-of-call decay in relationship ID order. A pack that declares no cognitive actors settles nothing,
and its runs have no `cognition` member. The scenario document's own `perception` member is
independent: it only records audience resolutions.

`ports.recordedBeliefPolicy` (optional) is for a replay: the belief-policy version the replayed
journal recorded, passed to kernel `beliefPolicyOf`. `null`, a journal recorded before #485, which
carries none, replays with learning off (version `none`) and so reaches its recorded hashes. `"none"`,
the version such a replay records as `cognition.beliefPolicy`, replays the same way, so a recorded
version is passed back as read. Any other version than the world's policy is `MALFORMED_INPUT` at
`ports.recordedBeliefPolicy`, as is a value that is neither a string nor `null`. A pack whose belief
policies are themselves refused (two of them, or a malformed one) is `MALFORMED_INPUT` at
`pack.policies.<path>`, not at the port. A live run leaves it out.

Relationships have no replay port: pre-release, a journal recorded before #541 is not replayed. A
pack whose relationship policies are refused (two of them, or a malformed one) is `MALFORMED_INPUT`
at `pack.policies.<path>`.

The reference `familiar-neighbour` scenario pins relationships: the keeper's familiarity toward the
dependent grows by the policy's increment per arrival up to its cap, the dependent (reduced detail)
forms none, the dependent eating at the dish the keeper walks to weakens the keeper's trust in a new
revision, and edges left without evidence decay per simulated week
([golden review](../../../docs/relationship-golden-review.md#the-familiar-neighbour-golden)).

The reference `learned-snack-dish` scenario pins the whole loop against an explicit control: a controlled
meal (`resource.consume` with `consumerId`) forms the keeper's belief, the belief turns its next hungry
choice to the snack dish, and the dish emptied in front of it revises the belief to revision 2
(`contradicted`), after which the keeper chooses as the control does
([golden review](../../../docs/485-belief-golden-review.md#the-learned-snack-dish-golden)).

## Assertions

- `path`: `{ kind, id, run, path, operator, value }` compares a value in a recorded run.
- `eventCount`: `{ kind, id, run, eventType?, from?, to?, where?, operator, value }` counts filtered events.
- `equivalence`: `{ kind, id, equivalence, expect }` checks a declared equivalence.

`operator` is one of `eq ne lt lte gt gte`. Each assertion is recorded as `passed: true|false`; a failing
assertion never causes a refusal.

## Rules

Pack rules run by default (issue 525). After every kernel call the runner evaluates the pack's rules over
that call's transition with kernel `evaluateRules` ([rules](../../kernel/docs/rules.md)), at the causal
depth of the command that made it: 0 for a step's own command. Event and schedule rules read every call.
Threshold and geofence rules compare two states, so they read only the calls that end where every advance
mode stops: a command's or a firing's call, the call that reaches an advance's target, and the call that
reaches a time an event or schedule rule fires at. They compare that call's state with the state at the
previous such point (each step starts one), so a live advance's extra chunk boundaries never change what
they see.

A firing runs at its own simulation time, after that time's transitions. Before each advance call the runner
looks ahead: it runs the advance through the kernel without recording anything, finds the first time at or
after now at which an event or schedule rule emits an intent, and stops the advance there (a new part of the
same chunk). The chunk keeps one `commands` record, with the chunk's own command ID and `targetTime`; when
it ran in more than one part, the record adds `parts`, the number of parts, and `partCommands`, each part's
`{ commandId, targetTime }` in order (a summarised run, which keeps its records bounded, records `parts` only): the first part runs under the chunk's command ID with its own, earlier
`targetTime`, each later part under its own ID, and the events of each part carry that part's ID. An advance
stopped more than the chunk bound times without the simulation time moving is refused
`SCENARIO_BOUND_EXCEEDED`. The calls of the
parts read the learned cognition the chunk started with, as the uncut call would. A live and a fast-forward
advance, or one advance and two halves, therefore run the same firings at the same times from the same
state. Once a call (or part) has finished, each firing it queued runs, in the evaluator's order (time, rule
id, version, firing, intent), as an ordinary world command at that time: its payload is the intent's
evaluated payload with `schemaVersion` set to the intent's command version. A rule integer in a top-level
field whose command contract takes a bigint (`at`, `observeUntil`, `targetTime`, `unitsPerSecond`: simulation
times and fixed-point quantities) or inside a nested value stays a bigint; elsewhere one within the
safe-integer range is passed as a number. The kernel validates and executes it as it does any step command.
The firings its own transitions queue run at its depth + 1, right after it and before the next firing.
After a command step's or an advance part's firings run at a time, a later zero-time kernel call at that
same time (what the firings' commands set in motion there, such as a re-dued decision) runs at the deepest
committed firing's depth, so a firing it sets off runs at that depth + 1 and the chain stays bounded by
`maxDepth`. That depth carries across the chunks of a live advance, across advance steps and across a
`restart` (its snapshot keeps it) until the simulation time moves or a step's own command commits, which
starts again at depth 0, so a firing's depth never depends on where an advance is cut. A `command` or
`retry` step whose command commits no event (refused, or a retry that changes nothing) is no new cause:
the carried depth stands. One reaction tree (the
firings one step's or part's transitions set off, at every depth) runs at most the evaluator's
`RULE_MAX_FIRINGS` (4096) commands (`SCENARIO_RULE_TREE_BUDGET`; the internal
`ruleTreeBudget` port may only lower it, so a test reaches the bound without 4096 commands). A
rule's `budget.maxDepth` bounds a chain: a firing past it emits
nothing. A refused intent is recorded and never retried.

Each firing is one record of `rules.firings`, in the order it ran: `{ call, firingId, ruleId, ruleVersion,
depth, trigger: { kind, key, firedAt }, intent: { intentKey, commandType, commandVersion, payload },
commandId, disposition, ... }`. `call` is the kernel call whose transition fired it. `firingId` is kernel
`ruleFiringId`: `rule-firing:` and the SHA-256 of the canonical `[worldId, timelineId, ruleId, ruleVersion,
triggerKey, intentKey]`, where `triggerKey` (`trigger.key`) is the trigger event's ID, the schedule
occurrence, or `<time>/<subject>` for a threshold or geofence endpoint. `commandId` is the scenario's
deterministic command ID for `rule:<firingId>`, and every event that command produces carries `ruleFiringId`.
`disposition` is one of:

- `committed`, with the command's `calls` and `events`;
- `stored`, only under a kernel driver that stores a command without running it (its `call` returns
  nothing): the command was accepted for storage and its outcome is not known to the runner;
- `refused`, with the kernel's `code`, `path` and `check`;
- `suppressed` (`commandId: null`, no `payload`), with `reason`: `depth` (past `maxDepth`), `fanout`
  (past `maxFanout`), `cooldown` (inside `cooldownMs`), one record per intent the rule would have emitted;
  `budget` (past the reaction tree's `RULE_MAX_FIRINGS` commands); or `duplicate`, a firing ID that
  already ran, so no firing runs twice, a restart included.

Firings of `condition-false` and `binding-failed` trace entries are not firings and stay in `trace` only.

An equivalence over `rules` compares each firing's `ruleId`, `ruleVersion`, `trigger.firedAt`, `depth`,
`disposition`, `reason` and `code`, in order, beside `intents`, `trace` and `cooldowns`. The firing,
trigger and command IDs are left out: they derive from the command that made the trigger, which differs
between a live chunk and an aggregate advance of the same span.

A document may set `rules: "off"` (the only value it takes) to record intents without running them, as
before issue 525: the run then records `disposition: "recorded-not-executed"` and no `firings`, byte for byte
as before. The five Wave 1 long-run documents set it, as they set `learning: "off"`, by the owner's decision on issue
525 (2026-12-02). The long runs prove one claim: a long horizon stays identical across runtimes and across
small-step and aggregate advance. Rule execution is proven elsewhere, by the rule-firing journeys and the
reference scenarios. Running rules in them would cost about 223 s against the 73.6 s budget of one 30-day
run, and a claim already proven by something cheaper is not run again at length; no long-run budget is
raised. A simulator CLI state file recorded before issue 525 (its run says
`recorded-not-executed`) is verified and extended with rules off, so it reaches its recorded hashes
([CLI](cli.md)).

## Bundle

Closed top-level fields: `kind` (`clockgrove.scenario-bundle`), `version`, `versions` (simulator, pack
engine, canonical encoding, catch-up engine, audience resolver, random contract and algorithm, behaviour
policy, scripted cognition, scenario schema, genesis bundle), `pack`, `artifact` (hashes), `kernel`
(registry identity), `prng` (named streams), `genesis` (initial state hash and seed projection),
`scenario` (the decoded document), `scriptedInputs`, `runs`, `equivalences`, `assertions`,
`replayVerified`, `bundleHash`.

Each entry of `runs` records: `name`; `randomState` before and after; `commands` (ordered, with retry and
restart outcomes); `scheduledInputs`; `scheduleMutations`; `schedule` (initial, remaining, next due);
`events` (with reducer versions); `decisions` (candidates, features, exclusions, draws, selection and
scripted references); `rules` (`evaluated`, `rules`, `evaluations`, `intents`, `trace`, `cooldowns`,
and `firings`, see [Rules](#rules); with `rules: "off"`, `disposition: "recorded-not-executed"` in place
of `firings`); `perception`; `eventCounts`; `startStateHash`; `finalState`;
`finalStateHash`; `replay`; and, for a pack that declares cognitive actors, `cognition`.

`scriptedInputs` lists every scripted cognitive input as `{ scripted: true, origin: "cognitive-seed", ref,
entry }`, so it cannot be mistaken for observed memory. `replay` records whether replaying the semantic
events from the initial state reproduces the final state hash; `replayVerified` is true when it does for
every run.

## Summarised recording

`recording: "summarised"` is an opt-in for long-horizon qualification runs (a simulated year of
`clockgrove.test-world@1` is about 1.6 million events). It changes only how each run is recorded, never what
the kernel does, so the final state, its hash and the random state equal those of a full recording. Memory
then grows with the world (objects, schedules, the document's steps) and one kernel call's output, not with
the horizon, with one exception: while learning is on (see [Cognition](#cognition)), the runner keeps each
belief's revisions, because the fold checks a new revision against its belief's whole chain. They grow by one
per meal of a learning actor at a food or water holder, and each kernel call that settles cognition reads
them once. Of the episodes, it keeps only those still among an actor's 64 learned episode entries. With
learning off, as in the Wave 1 long-run documents, it keeps neither. No pack scenario under `scenarios/` uses it; the Wave 1 long-run qualification documents under
`worlds/<dir>/long-runs/` do. The bundle `kind`, `version` and `versions` are unchanged;
the document recorded in the bundle says which mode produced it. The bundle is canonical and hashed as
usual, so Node and workerd produce byte-identical summarised bundles.

In a summarised run, each ordered record list (`events`, `decisions`, `scheduledInputs`,
`scheduleMutations`, `perception`, `cognition.episodes`, `cognition.beliefs`, and `rules.evaluations`, `rules.intents`, `rules.trace`, `rules.firings`) is replaced by
`{ count, digest }`. `digest` chains SHA-256 over consecutive batches of 1024 records,
`digest = sha256(canonicalBytes([previous, batch]))` from `previous = null`, closed by the last (possibly
empty) batch. It digests the records a full recording would list, so call and chunk boundaries do not
change it. Every other run field (`commands`, except that a chunk run in parts keeps `parts` without its
`partCommands` list, which grows with the parts; `schedule`, `randomState`, `eventCounts`,
`scriptedInputsUsed`, `startStateHash`, `finalState`, `finalStateHash`, `replay`) is the same as in a full
recording. `replay` replays each kernel call's events as they arrive instead of the whole list at the end.
The run also carries `recording: "summarised"` and `summary`:

- `subjects`: per object id (the event payload's `objectId`, else `childId`, else `fromObjectId`, else
  `object.objectId`) and event type, `{ type, count, first, last }` with the first and last simulation time.
- `causes`: per acting object id and event type, `{ actorId, events: [{ type, count, first, last }] }`, keyed by
  the event's `attribution.effectiveActorId`, the payload's `actorId` and the world vocabulary's declared actor
  (`worldEventRole(event, "actor")`: the mover of a movement event, the eater, the conceiving parent), each once.
  The declared actor of `containment.put`, `containment.removed`, `containment.transferred`, `location.changed`
  and `resource.transferred` is the object moved or given, so those are credited to their attribution and payload
  `actorId` only: a dead body that is moved or taken from is not acting, the one that moved or took is.
  Pack-declared verbs appear here under the actor that issued them.
- `resources`: per resource kind, `{ kind, initial, causes: [{ type, quantity }] }`: `initial` is the kind's total
  over the seed state, and each cause the net signed bigint quantity of one journaled event type (created,
  retired, offered, consumed, appeared, spoiled, weather-integrated, a growth yield, boundary exchange).
  Transfers net zero and are not recorded. The simulator keeps this ledger itself, independent of the kernel's
  `resource.quantity-conservation` invariant: `initial` plus the causes equals the kind's final total.
- `conservation`: `{ check: "resource.quantity-conservation@1", violation }`, the kernel's own conservation
  verdict over the whole run. The engine adds every call's events to the kernel's
  `addResourceQuantityChanges` and, at the end, runs `checkResourceQuantityConservation` from the seed state to
  the final state; `violation` is the offending path, or null when every kind's world total and every holder's
  quantity changed by exactly what the journaled events say.
- `schedulePeak`: the largest schedule queue after any kernel call; `scheduleDuplicateIds`: schedule entries
  sharing an id, summed over calls.
- `undispatchedDecisions`: consumed `world.decision` schedule entries that could not be dispatched.
- `equivalenceViews`: for each declared equivalence the run takes part in, `{ id, events, decisions, rules }`:
  the `{ count, digest }` of exactly the compared view of that field (`rules` is `{ intents, trace,
  firings, cooldowns }`). Equivalences over `events`, `decisions` and `rules` compare these; `eventCounts` and
  `finalState` compare as in full recording. Each equivalence result equals the full recording's.
- `eventCountAssertions`: `{ id, observed }` for each `eventCount` assertion on the run, counted while
  recording. `path` assertions read the summarised run, so a path into a replaced list finds `{ count,
  digest }`.

What the §9.3 long-run invariants read in a summarised run:

| Invariant | Summarised evidence |
| --- | --- |
| No negative or conjured resources | `finalState` quantities; `summary.conservation`: the kernel's verdict names no violation; `summary.resources`: each kind's `initial` plus its causes equals its final total |
| No orphan active objects or containment cycles | `finalState` |
| No duplicate births, deaths or schedules | `summary.subjects` counts per object, `scheduleDuplicateIds` |
| Event volume bounded relative to semantic transitions | `eventCounts`: per type, the small-step run exceeds the aggregate only for declared integration types, and those by at most one final group per step; per-chunk `commands` (calls and events) |
| Scheduler queue bounded under world policy | `schedulePeak`, `schedule.remaining` |
| Deterministic population, resource and lifecycle summaries | `finalStateHash`, `subjects`, the stream digests |
| Decision and action references resolve | `undispatchedDecisions`, `scriptedInputsUsed`, `replay` |
| No inactive or dead actor acts autonomously | `subjects`: the actor's death is its `lifecycle.died` `first`; `summary.causes`: no event of any type the dead actor performed (declared actor, attribution or payload `actorId`) `last` after its death |
| No private perception in public client-view input | `perception` count and digest only; the record contents need a full recording |

Small-step versus aggregate equivalence uses `equivalenceViews`, as above.
