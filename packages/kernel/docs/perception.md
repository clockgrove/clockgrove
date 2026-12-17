# Perception and audiences

The pure `resolveAudience(event, sourceState, policy, options?)` uses
`clockgrove-audience-resolver@3`. It returns `{ok: true, value}` or `{ok: false, error}`.
A mismatched event `sourceRevision` yields `revision-conflict`. An injected
`spatialIndexFactory` is excluded from hashing.

## Inputs

| Input | Exact keys |
| --- | --- |
| `event` | `version` (1), `type` (a perceivable movement, containment, object or resource event), `eventId`, `modality`, `sourceRevision` (bigint), `spaceId`, `actorId`, `targetId` (at least one of the two set), `regionIds` |
| `policy` | `version` (3), `modalities` (declared integer ranges), `occlusions`, `attention`, `access` (`deny` or `reduce` per observer), `subscribers`, `viewers` |

Modalities: `sight`, `sound`, `smell`, `touch`, `social`, `system`, `interpreted`. A version-2
policy, without `attention`, is also accepted.

## Output

- `perceptions`: one per included world observer, each with a SHA-256 `hash` of the canonical
  resolver version, event identity, observer, modality, detail level and reason.
- `reasons`: one per candidate: outcome, one reason code, every naming source, detail level and
  reduction.
- `clientInterest`: inputs for subscribed viewers, plus a hash.

Lists are sorted by observer id. The value is deep-frozen and canonically identical for identical
input.

## Candidates

Each source is also the inclusion reason code:

| Source | Who |
| --- | --- |
| `direct-target` | The event's target |
| `event-actor` | The event's actor |
| `containing-space` | The container of the actor, else of the target |
| `space-contents` | Active entities in the event space |
| `nearby-peer` | Entities inside the event's regions (exact membership via the spatial index) |
| `ancestor-space` | Entities standing in an ancestor place of the subject's place |
| `explicit-subscriber` | Declared subscribers |

Dead or retired entities are never candidates.

**Ancestor places.** The state's regions declare a semantic hierarchy through `parent` references
([spatial contracts](../../domain/docs/spatial.md#semantic-hierarchy-and-dwell)). The subject (actor,
else target) stands in `placeOf` its pose; its ancestor places are that place's `regionAncestors`.
An unknown parent or a cycle is `invalid-input` at `sourceState.spatialRegions[i].parent...`.

## Exclusions

Exclusions apply in this order; the first that applies is recorded.

| Code | Rule |
| --- | --- |
| `modality-range` | Outside the declared range, or no range declared. Applies only to observers named solely by `space-contents`, `nearby-peer` or `ancestor-space`. |
| `declared-occlusion` | An occlusion names the observer and modality. |
| `inattentive` | An `attention` entry `{observerId, modality}` names the observer; detail level `none`. |
| `privacy-excluded` | Access `deny`. |
| `viewer-unsubscribed` | An unsubscribed viewer. |

- Access `reduce` keeps the observer at detail level `reduced`, with reduction `privacy-reduced`.
- Attention never excludes a participant (`direct-target` or `event-actor`).
- Attention entries are unique per observer and modality.
- Viewers produce only client-interest inputs, never perceptions. The scene stream decides each
  socket's audience through the viewer path (see
  [server-decided audiences](../../../docs/protocols/realtime-projection.md#server-decided-audiences)).

## Rain and declared ranges

Optional `weatherRanges` entries are `{modality, rainIntensity, range}`, one per sight,
sound or smell. Thresholds are integer basis points (1–10000). Ranges are nonnegative
safe integers capped by the declared base range.

For matching entries, the resolver requires canonical `WorldState`. It applies the
shorter range when either endpoint meets the rain threshold after its covering
`locationId` shelter's protection. Ordinary range exceptions still apply.

## Refusals

Frozen `{code, path, check?}`, never thrown.

| Code | Path | Check |
| --- | --- | --- |
| `invalid-input` | `event`, `sourceState`, `policy` or the offending field | none |
| `unsupported-input` | `event.type`, `event.modality`, `policy.modalities[i].modality`, `policy.occlusions[i].modality`, `policy.attention[i].modality` | none |
| `unknown-event-version` | `event.version`, `policy.version` | none |
| `revision-conflict` | `event.sourceRevision` | `perception.source-revision@1` |
| `precondition-failed` | `event.actorId`, `event.targetId`, `policy.subscribers[i].observerId`, `policy.occlusions`, `policy.attention`, `policy.access` (names an unknown observer) | `perception.observer@1` |
| `precondition-failed` | `event.spaceId` (no entity is in that space) | `perception.space@1` |
| `precondition-failed` | `event.regionIds[i]` | `perception.region@1` |
| `handler-failed` | `resolver` (any non-refusal exception) | `perception.resolver@1` |

The `perception` section of the [evidence reports](evidence.md#evidence-report-files) uses the
named stream `perception` (seed `perception-audience-v1`).

Local [confrontation outcomes](../../simulator/docs/in-page-host.md#local-confrontations) form resident-only episodes.

## Anchored observers and sound through exits

`resolveAnchoredPerception(state, source, policy, anchor)` reads the state immediately after
the committed event. The caller supplies an authorized space, a separate observer id (a world
entity id is refused) and a ceiling combining the source's privacy and the reader's authority.
A ceiling of `none` yields nothing. At `reduced` the result omits both participants. Directed
events are unavailable to bystanders. An anchor may supply a pose. Otherwise it stands at the
origin in the first occupant's frame, using the subject's frame if the room is empty.
It enters the same candidate pass as a character and creates no cognitive drafts.

`perceptionPolicyOf` uses installed visitor spaces to supply `soundNeighbors` to the resolver
for characters and anchors. Physical events declared as sound, and the impact of a sight-based
`containment.removed`, can reach a bystander through one outgoing exit between open rooms.
Because room frames can differ, one exit costs one unit of effective sound range. The range
must be declared and positive after weather adjustments. Occlusion, attention and access still
apply. A listener hears only reduced sound with reason `nearby-peer`. The resolver reports
the listener's room in `heardIn` for included or inattentive listeners. No signal propagates
further. Local observers keep the original modality. Without visitor policy, the resolver
uses its existing spatial tests.
