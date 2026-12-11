# Perception and audiences

`resolveAudience(event, sourceState, policy, options?)` is pure and versioned (resolver
`clockgrove-audience-resolver@3`). It returns `{ok: true, value}` or `{ok: false, error}` and never
throws, even when an injected `spatialIndexFactory` (never hashed) throws. It reads only the state
at the event's `sourceRevision`; any other revision is `revision-conflict`.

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

A policy may add `weatherRanges`: up to three unique `{modality, rainIntensity, range}` entries,
for `sight`, `sound` and `smell` only. `rainIntensity` is an integer threshold in 1–10000 basis
points. `range` is a non-negative safe integer no greater than that modality's declared base range.
Absent declarations preserve ordinary ranges. Fog has no canonical state in this contract.

The resolver reads canonical weather at the event's source revision, never viewer weather or a
renderer. For each endpoint, its declared `locationId` shelter reduces rain by its `rainProtection`
when `shelterMatches` confirms the shelter covers that pose. Clothing does not affect sensory air.
The wetter endpoint determines whether the shorter range applies: both endpoints must be sheltered
to escape exposed rain. This is a bounded endpoint model, not a ray or atmospheric simulation.
Range exclusions still use `modality-range`; participants and distance-free sources retain their
existing rules. An enabled weather declaration requires a valid canonical `WorldState`.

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
