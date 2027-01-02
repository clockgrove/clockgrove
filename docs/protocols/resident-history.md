# Resident life history

`POST /v1/runtime/residents/history` takes `ResidentHistoryRequest`: version 1, four scope IDs,
`actorId`, and optional unsigned-decimal `beforeSequence`. The SDK exports its request/response
decoders and `WorldClient.readResidentHistory`. The text command is
`residents <actorId> [beforeSequence]`; JSON-string IDs preserve whitespace and escapes.

The reader needs `runtime:world-observe`, `public_scene`, and exact current scope authority before
hydrating canonical state. Unknown actors or an actor outside the requested space are unavailable.
Retained dead lineage remains addressable without a current scene entity. Retention follows the
[domain lifecycle contract](../../packages/domain/docs/lifecycle.md), not unlimited history. A
retained resident whose parent the bounded lineage dropped is still served; that `parentIds` item
is `{ actorId, status: "evicted" }` instead of the bare ID.

The response includes scope, actor, canonical revision/time, alive/dead/not-configured status,
public parent IDs and household/member IDs, major public lifecycle events, and own archived or
death-locked session metadata. It never copies canonical lifecycle or event payloads wholesale.
Event reasons describe recorded birth, conception, milestone, stage change, death cause or successor
intent, with event and command IDs usable by [Recorded Why](living-yard-observation.md#recorded-why).
Death health, conception deadlines and stage indices never enter public event summaries.

`lifecycle` is `withheld` for ordinary observers, `null` without lifecycle, or stage name/index,
birth time and generation for viewers holding both `runtime:world-inspect` and `operator_evidence`.
That additional disclosure uses inspector admission and audit. Public event summaries do not
reveal stage names even when the event records a stage change.

`archives` is `withheld` without a resolved persona and `conversation` ceiling. On a branch both come
from the caller's branch conversation membership, as for the conversation routes. Otherwise it lists
only the caller's own archived/locked sessions for the selected actor and exact space, with session
ID, title, state and creation/update times. It contains no transcript, participant list or another
principal's session, including for inspectors.

Each page scans at most 100 partition positions, the existing object-history bound. Events are
newest first, and `beforeSequence: null` means no older window. An empty page can still have a
continuation. Each continuation is an explicit read against current canonical head; branch reads
use pinned history cuts. No read marks a session or journal item read, changes state, or follows
pages automatically. Foreign tenant/world/timeline/space authority is refused. Existing observation
refusals and inspector rate limiting apply.

## Owner inspection

`WorldClient.inspectResidentBeliefs` posts version 1, the four scope IDs and
`actorId` to `/v1/runtime/residents/beliefs`. It requires an owner membership
with `runtime:world-inspect` and `private_cognition`. Inspector admission and
audit use `decision-cognition` with the JSON pair `["resident", actorId]`.

Each belief includes its current revision, words and the perceptions behind
its episode. Regard uses the installed policies at recorded simulation time.
Wrongs and kindnesses cite belief IDs. Recognized personas have public visitor
names. An anonymous deed supplies no identity.
