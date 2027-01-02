# Preview comparison

## Intent and hypotheses

Request `section: "intent"` with the completed sibling commands and their matching horizon.
The semantic summary uses the successful application’s normalized `WorldChangeset` and
`changesetHash`. It preserves `intentSummary` and the validator’s canonical operation order.
Each `intended` operation identifies its `opId`, action, target kind and normalized subject.
The subject of an environment seed is its field. The `hypothesis` section preserves the
source, assumptions, risks and expected effects, including each effect’s cited operation IDs.
An expectation remains a hypothesis even when a later run supports it.

## First changed decision

The `consequence` section compares the preview run with its unchanged control. The source
reader supplies the two scoped runs from the same immutable fork cut under matching advance
bounds. For each run it supplies recorded routine decisions in simulation-time order, then
actor ID in UTF-16 order, preserving each actor’s decision order at that instant. Kernel
decision drafts include a repeated choice even when it emits no `routine.selected` event.

`changed` gives the first differing actor, decimal simulation time, and control and preview
choices. A choice names the action and its target. A missing decision is `null`. `unchanged`
means the recorded choices agreed throughout the supplied runs. Full traces, scores, ratings
and reference lists can diverge while an actor makes the same choice.

The source reader must authorize both scopes and apply the current and fork-pinned audience
constraints before supplying evidence. If either effective ceiling omits `private_cognition`,
the section returns only `label: consequence` and `status: withheld`, without reading either
trace stream. A reader must distinguish unavailable recordings from a recorded empty run.

## Same-cut controls

Verify both stored manifest hashes against their addressed branches. Distinct forks of the
same parent have different destination IDs, fork request IDs, branch state hashes and branch
queue hashes. Compare their parent-facing manifests, including membership, per-partition
heads, cognition, policies, schedules and random state. An older snapshot can carry a read
seed. Verify its recorded queue under its original branch address and again under the parent
address before comparing it. A later live fork can serve as control only if its entire
parent cut still agrees.

For one recorded advance, match the Why record to its receipt, world, space and fork. Both
advances must have completed through the requested simulation time. Return `unavailable`
for an incomplete window or unavailable evidence. A ready application must retain the
same normalized changeset, ordered commands and committed operation receipts before its
operations can be reported as applied. An applying or failed application keeps its status.

## Reading one recorded decision step

An author can request the `first-decision` section with
`POST /v1/runtime/previews/compare`. Its version-1 JSON body names the live parent
(`tenantId`, `worldId`, `timelineId`, `spaceId`), `previewTimelineId`,
`controlTimelineId`, `changesetId`, `previewCommandId`, `controlCommandId`,
`actorId` and the decimal simulation-time bound `through`. Set `section` to
`first-decision`. The request accepts ten journal IDs of at most 1,024 UTF-8 bytes
in a 64 KiB body, including JSON escaping. Its reply contains one `consequence`
section with the decision status described above.

The creator needs current parent authoring and inspection authority, audience
access to each branch, and the same membership that created both forks.
Reading decisions also requires the current and originally authorized private
ceiling. A withheld response contains only its label and status. The comparison
uses one database snapshot and records the caller's request digest in the
existing rate-limited inspector audit. It writes no world commands.

The control must have no registered changeset. Its ordinary public advance
starts at the cut revision in the selected space. The preview's ready, committed
operation receipts connect that cut to its advance. The two sealed advance
commands must have identical payloads, including budgets, and both must reach
`through` completely. A missing receipt or incomplete window is `unavailable`.
A non-sibling cut or unequal step budgets is a `branch_base_mismatch` refusal.
A later applying or failed application on the preview closes the comparison with
`branch_apply_pending` or `branch_apply_failed`, including requests naming an
older ready application.

## Creating the control and preview

Post the live scope, `version: 1` and a stable `pairId` to
`/v1/runtime/previews/fork-pair`. The current live author needs the private-cognition
ceiling required by an ordinary fork. Optional `modelCallLimit` grants that many calls to each branch independently. Each defaults to zero. The response contains the version, pair ID,
`previewTimelineId` and `controlTimelineId`. Apply the changeset to the preview.

Both forks share one live barrier and its pinned snapshots. The authorizing decisions,
receipts, timelines and manifests commit together. A pair needs two branch slots.
Retrying the same pair as the same member returns its original handles after live moves.
The control receives no changeset. Comparison checks its unchanged base and uses the two
declared roles of a registered pair. Previously created independent siblings retain their original same-cut check.

## Bounded paired fast-forward

An authorized author posts the same parent scope, changeset and two sibling IDs to
`POST /v1/runtime/previews/fast-forward` with `version: 1`, a stable `runId` and
a decimal simulation-time target `through`. Each sibling needs its own current
world-command grant. Both physical branch [clocks](../world-and-play.md#time) must be stopped. Each receives an
ordinary journaled advance from its declared starting revision, with identical
input and event bounds and a target capped at the interval start plus `maxSpanMs` (default seven
simulated days). Per branch, `maxInputs` defaults to 16 and allows up to 1,024;
`maxEvents` defaults to 4,096 and allows up to 4,096. Both minimums are one.
A branch that cannot finish within its budget records a refusal with zero events.
The production rule pass settles before the pair returns. Author-attributed
`preview.run.settle` receipts pin each settled revision, state hash and journal
position; linked continuation and comparison include those rule consequences.
An unrelated intervening command refuses settlement with `branch_run_conflict`.
No pending continuation can advance its clock later. The physical kernel makes
zero model calls. Actor wakes remain live-only.

For one explicit local actor greeting at the opening boundary, add `fixtureTurn` with
`fixture: "greeting-v1"`, `actorId`, and that actor's separate `controlSessionId` and
`previewSessionId`. The author must already participate in both sessions and hold both
branch command grants. Each arm requests one reservation from its own fork allowance.
A refused reservation yields `model_budget` at the opening time with each arm's durable
`fixtureAdmission` and the number of completed scripted calls. Both arms settle their
own greeting before the result is returned. A successful sibling keeps its private reply
and charge. An interrupted greeting resumes when the author repeats the same paired request
with access to both sessions. Each reservation is charged once. If both are admitted, the
physical advances proceed. Replies stay in their respective conversations.

Use `target: "next_material_event"` in place of `through` to stop both siblings at the
earliest material event in either branch, including work due at the starting clock. Each sibling gets one kernel probe at its starting
revision, with its installed policy, schedules, learned state and declared input/event bounds. Probe transactions roll
back. An authorized planning receipt pins the common target before either side advances.
Committed events must verify the material stop. Empty spans return `span_limit` and unfinished
commands keep the existing budget stop. The response exposes the time and normal receipt IDs.

Omitting `action` prepares and advances the pair. For interactive control, submit
the complete declaration with `action: "prepare"` and retain its control version.
Use `pause`, `resume` or `cancel` with the same declaration and the last
`expectedControlVersion`. Each accepted transition records the author's decision
and a stable receipt on the preview. Pausing or cancelling prevents further
physical commits on either sibling. A running sibling step settles before the
control takes effect. Earlier commits remain available. Resume a paused run with
`resume`, then `advance`. Cancellation and two settled step receipts are terminal.
Reusing a run with different execution bounds returns `branch_run_conflict`.

The pair returns each step's ordinary command ID, event count and stop reason.
A completed side reports its simulation time. The common stop is `horizon`,
`span_limit`, `kernel_budget` or `command_refused`. After an interrupted request,
repeat the same declaration to reuse each settled receipt and finish the other
side. For another interval, supply a new `runId` and the completed `previousRunId`.
The original author, parent scope, changeset and sibling IDs must match. Both prior
physical receipts must reach one time. That time starts the next span. An intervening
revision on either unfinished side prevents continuation.

To compare a linked interval, pass its `runId`, both command IDs and actual horizon.
Metrics describe the endpoint. Decision evidence describes only that interval.
A continuous advance can have different event IDs, revisions and decision boundaries.
Each settled step records its partition position, even when it produced no events.
A linked causal comparison starts at the immediately preceding step’s recorded positions.

### Preview resource stock and assets

A resource seed transfers its exact quantity from the installed world's finite stock to the chosen
branch entity. A behavior policy can designate one existing holder per kind in `previewSeedStock`,
for example `{"water":"fixture.household-water"}`. The seed identifies only its target, and existing
physical exchanges require a carried crossing or a named donor. This declaration supplies the donor
without borrowing from an unrelated holder. Both holders must be active and carry the same kind.
An absent declaration or insufficient stock produces a rejected command receipt with no transfer.
The journal attributes `resource.transferred` to the author and retains both object IDs.

A new entity uses its pinned pack archetype and traits. Fixed region placement uses the circle's
center, the minimum corner of a rectangle or box, or the first vertex of a polygon. An explicit
location supplies its existing pose. New resource holders begin empty. Asset bindings cite an ID
from the installed SDK asset manifest. Its digest verifies the IDs retained with a new installation
or supplied as a complete historical manifest proof.

Retyping preserves pose, location, needs and stock. Transfer stock before changing its kind. Removing an unoccupied non-actor uses ordinary retirement. A binding can be reassigned or removed by ID.

Editable components include shelter, weather exposure, conversation mode, resource and containment.
Resource edits preserve stock and its kind while nonempty. Container edits preserve parent and
capacity for current children. Moving contents uses ordinary containment commands. An installed instance
uses `objectId/componentType@1`; a created instance keeps its changeset ID. Edits retain the host
and explicit state across archetype changes. Cover edits settle prior exposure and reconcile
occupants. Conversation grants still govern Talk.

## Occupancy and succession

Moving a shelter can carry its occupants or evict them at their previous poses. Carry preserves offsets within a frame. Across frames, occupants arrive at the destination pose. Eviction also frees an occupied destination. Geofences compare each occupant’s committed poses before and after the move.

Portal endpoints name regions or single-root spaces. A new host uses the installed portal
archetype and starts closed. Updating endpoints preserves its status, and removing a portal
leaves its host. Both operations refuse to interrupt a traversal.

Creating a reference to an installed `clockgrove.lifecycle-successor-policy` in the
`lifecycle.successor` slot enables the named rule even when the pack has no default.
Removing the reference disables future intents. Deaths retain the rule or disabled
status in force at death.

## Partition metrics

On the same comparison endpoint, request `section: "partition-metrics"` with the two
completed command IDs, matching horizon, parent and siblings. Omit `actorId`. An optional
`resourceHolderId` compares one holder. The response labels the observed values
`consequence` and includes `control`, `preview`, `through` and a `changed` or
`unchanged` status. Each side reports living lifecycle entries (`null` when the pack
has no lifecycle), total food and water across the physical partition as decimal
strings, and rain intensity in basis points. With a selected holder, `holder` gives
its resource kind and quantity, or `null` when the entity is absent or has no resource.
These are measured outcomes at the named time. An author's expected effects remain hypotheses.

The reader uses the existing current and fork-pinned permissions to verify the two
immutable, private-classified fork manifests. The physical document additionally
requires the current and original public-scene grant. Each completed receipt pins the revision, time and physical state hash.
At a current head the reader verifies its stored partition document. After the branch
moves it reads the ordinary snapshot pinned at the cut and replays the recorded public
journal suffix through that command's final partition sequence. An empty step keeps its preceding position. The reconstructed state must
match all three receipt fields. Missing source coverage yields `unavailable`.
One current document or pinned historical snapshot may occupy up to 1 MiB per sibling.
Historical reconstruction admits at most 10,000 journal positions and 8 MiB of event
bytes per sibling. Exceeding a limit returns `compare_too_large`. The response omits
decision traces, memories, beliefs and resource-holder lists.

## Physical differences

Request `section: "physical-diff"` with the same paired receipts and horizon. Rows name an entity, component, space, frame, asset binding, rule, or schedule and give its `control` and `preview` projections. A missing side is `null`. Rule rows use the installed registry’s `id@version` identity and include the definition hash. Scheduled rules also show cadence and offset. Public decision and region-dwell queue entries show kind, due time, priority and catch-up class. Rule bodies and queue payloads stay out of the response.

The default page size is 25. Supply `limit` from 1 through 100 and pass `nextCursor` as `cursor` for the next page of the same comparison. Each request checks both siblings’ current and fork-time access. After access is withdrawn, a later page can return `withheld` with no identifiers. Physical projections admit 10,000 records per side and 10,000 differences per comparison. A page may occupy up to 1 MiB.

## Causal events

Request `section: "causal-events"` for public material additions, removals, payload changes and changed parents. Sources cite actual journal events. Matching uses simulation time, event type, actor, target and occurrence. Both arms start at the fork for the first interval. A linked interval excludes each sibling’s preceding receipt. Pages default to 50 differences and accept 1–100. Parent links stay within each visible interval.

## Recorded memory and belief differences

Request `section: "actor-cognition"` with an `actorId` and matched advance receipts. For each of `beliefs` and `memories`, the response reports the earliest differing recorded decision read, its simulation time, and its zero-based ordinal for that actor at that time. Each side lists the references actually used. An empty list is a decision with no reads of that kind. A null side had no decision at that ordinal. Recorded target, value, and effective time accompany a reference when available. An `unchanged` result means the actor's recorded decisions used the same evidence in the compared advances. A missing actor draft or required private recording yields `unavailable`. If either sibling withholds access, the response contains only the consequence label and `withheld` status.

## Execution evidence

Request `execution-evidence` for the two advance receipts and horizon. Each side reports its committed event count and, when retained, the number of routine decisions. The common fork records the number of named random streams and how many draws had already occurred at that cut. For a paired step, `windowRandomDraws` gives the difference between the locked starting and committed ending counters on each side. A recorded zero is `"0"`. An independent advance can lack counters. Its side is `null`, and the whole field is `null` if neither side has counters. `dispatchIntents` reports how many handoffs the physical command actually appended to each queue. The world-reaction consumer validates the command’s event batch and records its consumption. Branch perceptions may cite those events, while automatic actor wakes run on live. Independent advances without dispatch counts report `null` for that side or `unavailable` if both lack counts. Reading the counts requires both forks' original and current operator evidence. A separately requested branch Talk can record a model attempt and a preview delivery at the completed step’s simulation time. The model attempt belongs to the conversation run and the reply delivery cites its input message. Paired-window costs and simulated effects use the fixture fiber’s recorded run key. Operator evidence is required; otherwise both fields are withheld. Recorded physical-only runs report zero. Unpriced recorded attempts have a null cost, while missing run recordings report unavailable. Simulated effects count recorded simulated tool executions and branch preview deliveries.

`authoringPreparation` reports recorded compiler calls for the original creator's workflow which produced the exact preview and changeset. The total is a decimal string in microUSD, including `"0"` for recorded zero charges. An unpriced call leaves the total `null`. A missing workflow or compiler receipt yields `unavailable`. Both forks must permit operator evidence at creation and at inspection to disclose this field.

## Experimental rule version

`POST /v1/runtime/previews/experiments` accepts the parent scope, original preview and control timeline IDs, `changesetId`, `originalRunId`, `ruleId` and a newer `ruleVersion`. An original first interval must have selected the older signed rule in a governed update. Both versions must belong to its pinned pack. The author receives fresh sibling timelines, recorded advance outcomes and both version digests. The new run and later comparisons carry their experimental designation. Retrying returns the original experiment.

By default, creation requires a current live barrier equivalent to the original fork. Request `base: "retained"` to use the original physical snapshots and cognitive cut after live advances. Each partition needs its exact resumable snapshot, both original branches must remain active and accessible with the same database visibility snapshot, and the installed pack and physical membership must still match. A failed check leaves both new timelines uncreated. These experiments use the original requested kernel budgets and replay the other accepted operations.
