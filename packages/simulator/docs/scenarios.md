# Scenarios

`runScenario({ artifact, source, scenario }, { sha256 })` runs a scenario document against a built pack
artifact. It uses no clock, randomness or I/O. It resolves to `{ ok: true, value: { bundle, bytes } }` or
`{ ok: false, error: { code, path, message } }`. The bundle is deeply frozen, `bytes` is
`canonicalBytes(bundle)`, and `bundle.bundleHash` is the SHA-256 of the canonical bytes without that
field. Codes are in [Refusal codes](refusal-codes.md).

The pack is seeded with `seedGenesis` (refusals pass through), then each plan runs from the genesis
state. Before recording any accepted result, `checkWorldTransitionInvariants` checks every
command-independent world invariant, including per-holder resource accounting and closed-world causes.
This covers results from an external driver too. An inconsistent result is refused
`RESOURCE_CAUSE_INVARIANT`, in full and summarised recording. Runtime identifiers, durations, memory,
wall-clock values and host paths never enter the bundle.

The internal [incremental execution contract](incremental-execution.md) describes step-by-step execution.

## Scenario document

Required: `kind` (`"clockgrove.scenario"`), `schemaVersion` (`1`), `name`, `pack` (`{ id, version }`,
equal to the artifact's) and `steps`. Optional: `variants`, `equivalences`, `perception`, `learning`,
`rules`, `assertions` and `recording` (`"full"`, the default, or `"summarised"`; see
[Summarised recording](#summarised-recording)). Unknown fields are refused.

Bounds (`SCENARIO_LIMITS`):

| Bound | Limit | Refusal |
| --- | --- | --- |
| steps per plan | 256 | `SCENARIO_BOUND_EXCEEDED`, while decoding |
| variants | 8 | `SCENARIO_BOUND_EXCEEDED`, while decoding |
| equivalences | 16 | `SCENARIO_BOUND_EXCEEDED`, while decoding |
| assertions | 64 | `SCENARIO_BOUND_EXCEEDED`, while decoding |
| kernel chunks per advance | 4096 | `SCENARIO_BOUND_EXCEEDED`, while running |
| `maxInputs`/`maxEvents` | 1 to 100000 | `MALFORMED_INPUT` |
| supplied data nesting depth | 32 | `MALFORMED_INPUT` |

A live advance that needs more than 4096 chunks refuses at `scenario.steps[<n>].stepMs`. A step whose
continuation chain exceeds 4096 calls (a small `maxInputs`/`maxEvents` over a long span) refuses at the
step (`...maxInputs` for an advance).

## Steps

Every step has a key unique within its plan.

- `command`: `{ kind, key, type, version, payload, via? }`. `type` must be in the kernel command
  catalogue (else `UNCATALOGUED_COMMAND`). `world.advance` is refused `INVALID_STEP`; use `advance`.
  `payload.schemaVersion` is added when absent.
- `advance`: `{ kind, key, to, mode, stepMs?, maxInputs?, maxEvents? }`. `mode` is `live` (chunks of
  `stepMs`, required) or `fast-forward` (one kernel call, continued until complete; no `stepMs`).
  `maxInputs` defaults to 1024 and `maxEvents` to 4096. `to` must exceed the previous advance target in
  the plan (else `INVALID_STEP`) and not precede the current simulation time.
- `retry`: `{ kind, key, of }` resubmits the earlier command `of` unchanged and records the kernel outcome.
- `restart`: `{ kind, key }` round-trips state, schedules, random state, cooldowns, held rule groups and
  the rule firings already run at the current time through canonical bytes. It records the byte length,
  bytes hash and state hashes before and after.

Command ids derive from the pack identity and the stream `scenario:<scenario name>:<step key>`
(`<step key>:<chunk>` for advances, `<step key>:<chunk>:<part>` for later parts of a stopped advance).
The plan name is not part of it, so a variant step with a main step's key gets the same id.

### Capability steps

`via: { actor, capability }` submits the command through an actor's capability binding. `actor` is a pack
actor id; `capability` is `id@version` (else `INVALID_STEP` at `...via.capability`). The world-pack SDK's
`checkCapabilityCommand` ([collections](../../world-pack-sdk/docs/collections.md)) accepts the command
only when the actor holds that binding and the capability declares the command's type and version.

- Accepted: the command runs with attribution `effectiveActorId: <actor>`, `initiatorId:
  "simulator-scenario"`. Other commands have `effectiveActorId: "simulator-scenario"`. The record carries
  `via: { actorId, id, version }` and `capability: { actorId, id, version, kind }`.
- Refused: the kernel is not called and nothing changes. The record carries `via`, `capability: null` and
  the outcome `{ status: "refused", code, path, calls: 0, events: 0 }`, with `CAPABILITY_NOT_HELD` at
  `...via.capability` or `CAPABILITY_COMMAND_UNDECLARED` at `...type`. This is a recorded outcome, not a
  `runScenario` refusal.

A `retry` of a capability step repeats its verdict.

## Kernel driver

`ports.driver` (optional) is `(run) => ({ call, restart? })`, called once per plan with the run name
(`main` or a variant name). Each kernel call of that plan goes to `call(input, context?)` instead of the
pure kernel.

- `call` returns the kernel outcome, or `undefined` when it answered from a stored outcome. That is
  recorded as `{ status: "stored", calls: 0, events: 0 }` and changes nothing.
- A rule firing's command and its continuations get `context` `{ ruleFiringId }`, for the driver to put
  on the command's event drafts. Other calls get no context.
- `restart()` runs at each `restart` step, after the snapshot round trip.

A driver that calls the pure kernel leaves the bundle byte-identical. The journal parity harness
(`apps/runtime/test/journal-parity.ts`) uses one to run the same plans through the world-command use
cases against PostgreSQL. A driver that is not a function is `MALFORMED_INPUT` at `ports.driver`.

An optional `ports.onRelationshipRevision(run, eventId, payload)` observes each settled revision
in plan order, including in summarised recording. The payload is a frozen copy. Observers can
compare an external relationship ledger while preserving the canonical bundle. Likewise,
`ports.onLearningRecord(run, list, record)` observes frozen copies of each entry recorded in
`decisions`, `episodes`, `beliefs` and `consolidations`, including streams recorded as digests.

## Variants

`variants` lists `{ name, steps }` plans run from the same genesis state. The main plan is `main`;
variant names are unique and never `main`.

## Equivalences

`{ id, left, right, fields, eventTypes?, ignoreEventTypes?, ignoreStatePaths? }` declares two runs
materially equivalent over `fields`: `events`, `eventCounts`, `finalState`, `decisions`, `rules`.
`eventTypes` keeps only those event types, `ignoreEventTypes` drops some, and `ignoreStatePaths` removes
state paths (for example `["revision"]`) before comparing. The bundle records the declaration, whether
it holds and the differing fields; a divergent variant is `equivalent: false`.

The `events` and `eventCounts` views leave out integration bookkeeping, which varies with command
boundaries: the types `worldEventDeclaration(type).integration` marks (`needs.changed`,
`wellbeing.integrated`, `growth.integrated`, `resource.weather-integrated`, `time.advanced`). An
integration event with any nonzero declared quantity stays material, so every nonzero
`resource.weather-integrated` collection or evaporation is kept. Journal, replay and invariant checks
keep all events.

## Perception

`perception: { policy, modality?, modalities? }` supplies a kernel audience policy. For every perceivable
event, kernel `resolveAudience` runs and the reasons, perceptions and client-interest hash are recorded
(or the refusal, or `not-addressable`). Without it, `perception` is `[]`.

An event's `actorId` and `targetId` are its type's declared roles (`worldEventRole`); a role naming no
object of the post-event state is `null`. A `resource.consumed` names the food holder as target and its
optional `consumerId` as actor. Each perception is resolved against the state after the command that
journaled the event. In a fast-forward, ranges are measured from where actors stand when the whole
advance ends. The reference `differential-perception` scenario pins this.

## Cognition

The runner settles actors declared in `clockgrove.perception-policy` after each kernel command, retry,
advance chunk and continuation.

An `{ kind: "ask", key, actor, question }` step reads without a kernel call. Interpreted objects
(`clockgrove.conversation-mode`) describe their physical coordinates, frame and space, including
movement at the step time. Cognitive actors answer from up to 20 current beliefs and accessible
direct episodes. Ranking counts shared lowercase alphanumeric words of three or more characters,
breaking ties by memory kind and ID. After applying pack disclosure rules, `answers` records the mode,
scripted answer, cited revisions and withheld rule IDs. Runtime search uses PostgreSQL rank.

1. Kernel `foldWorldCognition` folds each call’s events from its starting state.
2. Declared actors included or marked `inattentive` by the audience resolver receive perceptions.
   Salient perceptions form `direct` episodes under `SALIENCE_POLICY`.
3. Evidence revises the owner’s belief under `clockgrove.belief-policy` or the
   [default](../../kernel/docs/beliefs.md). The world and timeline scope belief and revision IDs.
4. `worldLearnedCognition` supplies the next call with active, weakened and consolidated beliefs and
   accessible direct episodes alongside scripted entries.

A meal and decision inside one fast-forward call share the call’s starting cognition.
`learning: "off"` preserves perceptions and episodes while disabling belief formation and learned input,
including for small-step versus aggregate comparisons.

Completed commands sample eligible actors in the primary (first pack) space, one bounded page per cut
and one job per actor per cadence slot, including quiet actors. The installed or default consolidation
policy bounds history and reservations. Model-free maintenance uses the durable job’s frozen evidence
and receipt builder. Original episodes and revisions remain inspectable. `cognition.consolidations`
records material commits and refused slots with reasons. `cognition.accessibility` records newly
inaccessible episodes. `consolidation: "off"` disables maintenance for matched comparisons.

The same fold uses `clockgrove.relationship-policy` or the [default](../../kernel/docs/relationships.md).
Full-detail perceptions of another actor arriving (`presence`) or eating where the observer seeks food
(`harm`) revise the observer’s edge toward that actor. Known edges decay through each call’s end time.
Relationships are independent of learned input. Their policy controls them.

For cognitive actors, `cognition` records `perceptionPolicy`, `beliefPolicy`, `relationshipPolicy`,
`learning`, `episodes`, `beliefs` and `relationships`. Revisions retain settling order and
`{ call, eventId, payloadHash, ...payload }`. Relationship perceptions precede decay in relationship ID
order. The document’s separate `perception` member records audience resolutions.

`ports.recordedBeliefPolicy` (optional) is for replay: the belief-policy version the replayed journal
recorded, passed to kernel `beliefPolicyOf`. `null` and `"none"` replay with learning off. A string other
than the world's policy version, or a value that is neither string nor `null`, is `MALFORMED_INPUT` at
`ports.recordedBeliefPolicy`. A live run leaves it out. Refused belief or relationship policies (two of a
kind, or a malformed one) are `MALFORMED_INPUT` at `pack.policies.<path>`.

Reference scenarios that pin cognition:

- `learned-snack-dish`: a meal (`resource.consume` with `consumerId`) forms the keeper's belief, which
  turns its next hungry choice to the snack dish. The emptied dish revises the belief to revision 2
  (`contradicted`); the keeper walks on to the dish it cannot see until its next re-check excludes it
  as `believed-unavailable`, then chooses as the control does.
- `stale-snack-dish`: the dish is emptied out of the keeper's sight after a meal there. The keeper's
  next hungry choice still takes it by its `active` belief, at the belief policy's `assumedFreshness`
  (7500); arriving, it perceives the empty dish (a `movement.completed` episode), which contradicts
  the belief. The decision at arrival sees the dish (`unavailable`, true freshness); the next one
  excludes it as `believed-unavailable` and chooses as the control does.
- `familiar-neighbour`: the keeper's familiarity toward the dependent grows per arrival up to the cap;
  the reduced-detail dependent forms none; the dependent eating at the keeper's dish weakens the keeper's
  trust; edges without evidence decay per simulated week.

## Assertions

- `path`: `{ kind, id, run, path, operator, value }` compares a value in a recorded run.
- `eventCount`: `{ kind, id, run, eventType?, from?, to?, where?, operator, value }` counts filtered events.
- `equivalence`: `{ kind, id, equivalence, expect }` checks a declared equivalence.

`operator` is one of `eq ne lt lte gt gte`. Each assertion is recorded `passed: true|false`; a failing
assertion is never a refusal.

## Rules

Pack rules run by default. After every kernel call, kernel `evaluateRules`
([rules](../../kernel/docs/rules.md)) evaluates the pack's rules over that call's transition, at the
causal depth of the command that made it (0 for a step's own command).

- Event and schedule rules read every call.
- Threshold and geofence rules compare two states, so they read only calls that end where every advance
  mode stops: a command's or firing's call, the call reaching an advance's target, and a call reaching a
  time an event or schedule rule fires at. Each compares with the previous such point; each step starts
  one. Extra live chunk boundaries never change what they see.

**Timing.** A firing runs at its own simulation time, after that time's transitions. Before each advance
call, the runner runs the advance through the kernel without recording, finds the first time at or after
now when an event or schedule rule emits an intent, and stops the advance there as a new part of the same
chunk. The chunk keeps one `commands` record with its own command id and `targetTime`. If it ran in more
than one part, the record adds `parts` and `partCommands` (each part's `{ commandId, targetTime }`; a
summarised run records only `parts`). Each part's events carry that part's id. An advance stopped more
than the chunk bound times without time moving is refused `SCENARIO_BOUND_EXCEEDED`. The parts read the
learned cognition the chunk started with. So a live and a fast-forward advance, or one advance and two
halves, run the same firings at the same times from the same state.

A harness comparing independently submitted public commands can set
`advanceReadBoundary: "public-command"`. Each rule-split part then takes a fresh learned snapshot.
Continuations belong to the same submitted command. Authored scenarios default to the chunk snapshot.
The [native parity contract](../../../docs/runbooks/runtime.md#native-owner-scenario-parity) records the food-decay decision.

**Execution.** After a call or part finishes, each firing it queued runs as an ordinary world command at
that time, in evaluator order (time, rule id, version, firing, intent). Its payload is the intent's
evaluated payload with `schemaVersion` set to the intent's command version. A rule integer stays a bigint
in a top-level field whose command contract takes one (`at`, `observeUntil`, `targetTime`,
`unitsPerSecond`) and inside nested values; elsewhere a safe integer is passed as a number. The kernel
validates it like any step command.

**Depth and budgets.**

- Firings a command's transitions queue run at its depth + 1, right after it.
- A later zero-time call at the same time (what the firings set in motion, such as a re-dued decision)
  runs at the deepest committed firing's depth. That depth carries across live chunks, advance steps and
  `restart` until time moves or a step's own command commits (back to 0). So depth never depends on where
  an advance is cut. A command or retry that commits no event does not reset it.
- A rule's `budget.maxDepth` bounds a chain: a firing past it emits nothing.
- One reaction tree (all firings one step's or part's transitions set off) runs at most `RULE_MAX_FIRINGS`
  (4096) commands (`SCENARIO_RULE_TREE_BUDGET`). The internal `ruleTreeBudget` port may only lower it, for
  tests at the bound.
- A refused intent is recorded and never retried.

Each firing is one record of `rules.firings`, in run order: `{ call, firingId, ruleId, ruleVersion,
depth, trigger: { kind, key, firedAt }, intent: { intentKey, commandType, commandVersion, payload },
commandId, disposition, ... }`.

- `call` is the kernel call whose transition fired it.
- `firingId` is kernel `ruleFiringId`: `rule-firing:` plus the SHA-256 of the canonical `[worldId,
  timelineId, ruleId, ruleVersion, triggerKey, intentKey]`. `triggerKey` (`trigger.key`) is the trigger
  event's id, the schedule occurrence, or `<time>/<subject>` for a threshold or geofence endpoint.
- `commandId` is the scenario's command id for `rule:<firingId>`. Every event that command produces
  carries `ruleFiringId`.

`disposition` is one of:

- `committed`, with the command's `calls` and `events`;
- `stored`, only under a driver whose `call` returns nothing: accepted for storage, outcome unknown;
- `refused`, with the kernel's `code`, `path` and `check`;
- `suppressed` (`commandId: null`, no `payload`), with `reason` `depth` (past `maxDepth`), `fanout` (past
  `maxFanout`), `cooldown` (inside `cooldownMs`), `budget` (past the reaction tree budget) or `duplicate`
  (a firing id that already ran, restarts included). One record per intent the rule would have emitted.

`condition-false` and `binding-failed` trace entries are not firings; they stay in `trace`.

An equivalence over `rules` compares each firing's `ruleId`, `ruleVersion`, `trigger.firedAt`, `depth`,
`disposition`, `reason` and `code`, in order, plus `intents`, `trace` and `cooldowns`. Firing, trigger and
command ids are left out: they differ between a live chunk and an aggregate advance of the same span.

`rules: "off"` (the only value) records intents without running them: the run records `disposition:
"recorded-not-executed"` and no `firings`. The five long-run documents under `worlds/**/long-runs/` set
it, with `learning: "off"`. They prove only that a long horizon stays identical across runtimes and
across small-step and aggregate advance; rule execution is proven by the rule-firing journeys and
reference scenarios.

## Bundle

Closed top-level fields:

- `kind` (`clockgrove.scenario-bundle`) and `version`;
- `versions`: simulator, pack engine, canonical encoding, catch-up engine, audience resolver, random
  contract and algorithm, behaviour policy, scripted cognition, scenario schema, genesis bundle;
- `pack`, `artifact` (hashes), `kernel` (registry identity), `prng` (named streams), `genesis` (initial
  state hash and seed projection), `scenario` (the decoded document);
- `scriptedInputs`: every scripted cognitive input as `{ scripted: true, origin: "cognitive-seed", ref,
  entry }`, so it cannot pass for observed memory;
- `runs`, `equivalences`, `assertions`;
- `replayVerified`: true when every run's `replay` succeeded;
- `bundleHash`.

Each run records `name`; `randomState` before and after; `commands` (ordered, with retry and restart
outcomes); `scheduledInputs`; `scheduleMutations`; `schedule` (initial, remaining, next due); `events`
(with reducer versions); `decisions` (candidates, features, exclusions, draws, selection and scripted
references); `rules` (`evaluated`, `rules`, `evaluations`, `intents`, `trace`, `cooldowns`, and
`firings` or, with rules off, `disposition: "recorded-not-executed"`); `perception`; `eventCounts`;
`startStateHash`; `finalState`; `finalStateHash`; `replay` (whether replaying the semantic events from
the initial state reproduces the final state hash); and, for a pack with cognitive actors, `cognition`.

## Summarised recording

`recording: "summarised"` is for long-horizon qualification runs; a simulated year of
`clockgrove.test-world@1` is about 1.6 million events. It changes only what is recorded, never what the
kernel does: final state, its hash and random state equal a full recording's. No pack scenario under
`scenarios/` uses it; the documents under `worlds/<dir>/long-runs/` do. The bundle `kind`, `version` and
`versions` are unchanged; the recorded document names the mode. Node and workerd produce byte-identical
summarised bundles.

Memory grows with the world (objects, schedules, the document's steps) and one call's output, not with
the horizon. The exception is learning: while it is on, the runner keeps each belief's revisions (one more
per meal of a learning actor at a food or water holder) and the episodes still among an actor's 64
learned episode entries. With learning off it keeps neither.

Each ordered record list (`events`, `decisions`, `scheduledInputs`, `scheduleMutations`, `perception`,
`cognition.episodes`, `cognition.beliefs`, `rules.evaluations`, `rules.intents`, `rules.trace`,
`rules.firings`) becomes `{ count, digest }`. `digest` chains SHA-256 over batches of 1024 records:
`digest = sha256(canonicalBytes([previous, batch]))` from `previous = null`, closed by the last (possibly
empty) batch. It covers the records a full recording would list, so call and chunk boundaries do not
change it. Other run fields match a full recording, except that `commands` drops `partCommands`.
`replay` replays each call's events as they arrive. The run also carries `recording: "summarised"` and
`summary`:

- `subjects`: per object id (the payload's `objectId`, else `childId`, else `fromObjectId`, else
  `object.objectId`) and event type, `{ type, count, first, last }` with first and last simulation times.
- `causes`: per acting object id, `{ actorId, events: [{ type, count, first, last }] }`. An event counts
  once for each of its `attribution.effectiveActorId`, payload `actorId` and declared actor
  (`worldEventRole(event, "actor")`). For `containment.put`, `containment.removed`,
  `containment.transferred`, `location.changed` and `resource.transferred` the declared actor is the
  object moved, so only attribution and payload `actorId` count. Pack-declared verbs appear under the
  issuing actor.
- `resources`: per resource kind, `{ kind, initial, causes: [{ type, quantity }] }`. `initial` is the
  kind's total in the seed state; each cause is the net signed bigint quantity of one event type.
  Transfers net zero and are omitted. `initial` plus the causes equals the final total.
- `conservation`: `{ check: "resource.quantity-conservation@1", violation }`, the kernel's verdict over
  the whole run (`addResourceQuantityChanges`, then `checkResourceQuantityConservation` from seed to final
  state). `violation` is the offending path, or null.
- `schedulePeak`: the largest schedule queue after any call. `scheduleDuplicateIds`: schedule entries
  sharing an id, summed over calls.
- `undispatchedDecisions`: consumed `world.decision` schedule entries that could not be dispatched.
- `equivalenceViews`: per declared equivalence the run is in, `{ id, events, decisions, rules }`, the
  `{ count, digest }` of exactly the compared view (`rules` is `{ intents, trace, firings, cooldowns }`).
  Equivalences over `events`, `decisions` and `rules` compare these; `eventCounts` and `finalState`
  compare as in full recording. Results equal the full recording's.
- `eventBlocks`: `{ size, hashes }`, 8 hex characters per block of `size` events, at most 4096 blocks
  (`size` doubles from 1). A leaf is `sha256(canonicalBytes(record))`, a block the tree over its leaves,
  each node `sha256(left + right)` (hex text), all cut to 8 hex, so two blocks combine into one of the
  next size. A reference miss uses them to name where the events first differ.
- `eventCountAssertions`: `{ id, observed }` per `eventCount` assertion on the run. `path` assertions
  read the summarised run, so a path into a replaced list finds `{ count, digest }`.

What the long-run invariants read in a summarised run:

| Invariant | Summarised evidence |
| --- | --- |
| No negative or conjured resources | `finalState` quantities; `summary.conservation` has no violation; `summary.resources` balance |
| No orphan active objects or containment cycles | `finalState` |
| No duplicate births, deaths or schedules | `summary.subjects` counts, `scheduleDuplicateIds` |
| Event volume bounded relative to semantic transitions | `eventCounts`: the small-step run exceeds the aggregate only in integration types, by at most one final group per step; per-chunk `commands` |
| Scheduler queue bounded | `schedulePeak`, `schedule.remaining` |
| Deterministic population, resource and lifecycle summaries | `finalStateHash`, `subjects`, the stream digests |
| Decision and action references resolve | `undispatchedDecisions`, `scriptedInputsUsed`, `replay` |
| No inactive or dead actor acts | `subjects` gives the death (`lifecycle.died` `first`); `summary.causes` shows no event by that actor `last` after it |
| No private perception in public client-view input | `perception` count and digest only; contents need a full recording |

## Trusted authored-branch host

A local host can pass `authoredBranch: { principalId, worldMembershipId }` in `ScenarioPorts` to
simulate commands on an authored branch. Both identities are required nonempty opaque ids. This is a
trusted in-process execution port, like the kernel driver, and is not a scenario document field or a
runtime grant. It does not prove native branch admission or live promotion authorization.

Only catalogued authoring commands receive branch authorization and these author identities. The
kernel still validates their payloads against the built pack's validated archetypes, traits and asset
ids; the host cannot supply replacement definitions. Unsupported installed declarations still refuse.
Ordinary commands retain their existing attribution. Without the port, authoring commands remain
refused by the kernel, including when the document supplies an authoring command directly.

The fixture soak may opt into a bounded resident-arrival workload. It uses ordinary `world.entity.create`
commands, keeps the installed lifespan, resources and routine policy, and splits all advance variants
at the same arrivals. Catch-up and fast-forward durations include all kernel work in those plans,
including their authoring commands. The workload and actual creation attribution are returned alongside
the report; immigrants have no invented scripted cognitive declarations or provider calls.
