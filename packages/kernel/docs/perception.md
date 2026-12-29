# Perception and audiences

The pure `resolveAudience(event, sourceState, policy, options?)` uses
`clockgrove-audience-resolver@3`. It returns `{ok: true, value}` or `{ok: false, error}`.
A mismatched event `sourceRevision` yields `revision-conflict`. Hashes exclude `spatialIndexFactory`.

[word-budget]: # (30)

## Inputs

| Input | Exact keys |
|---|---|
| `event` | `version` (1), `type` (a perceivable movement, containment, object or resource event), `eventId`, `modality`, `sourceRevision` (bigint), `spaceId`, `actorId`, `targetId` (actor or target required), `regionIds`, optional `subjectId` |
| `policy` | `version` (3), `modalities` (declared integer ranges), `occlusions`, `attention`, `access` (`deny` or `reduce` per observer), `subscribers`, `viewers` |

Modalities: `sight`, `sound`, `smell`, `touch`, `social`, `system`, `interpreted`. Policy version 2, without `attention`, is also accepted.

[word-budget]: # (74)

## Output

Deep-frozen deterministic lists sorted by observer id:

- `perceptions` per included world observer, with SHA-256 `hash` over canonical resolver
  version, event identity, observer, modality, detail and reason.
- `reasons` per candidate supply outcome, code, all sources, detail and reduction.
- `clientInterest` contains subscribed viewer inputs and hash.

[word-budget]: # (49)

## Candidates

Sources double as inclusion codes. Dead and retired entities never qualify.

| Source | Who |
|---|---|
| `direct-target` | Target |
| `event-actor` | Actor |
| `containing-space` | Subject's container |
| `space-contents` | Event-space occupants |
| `nearby-peer` | Exact event-region members (spatial index) |
| `ancestor-space` | Occupants of ancestor places |
| `explicit-subscriber` | Declared subscribers |

A thing made, retired, divided or joined is `subjectId`, or whatever holds it, wherever its actor is.
The subject (`subjectId`, else actor, else target) occupies `placeOf` its pose. `regionAncestors` follows
[region parents](../../domain/docs/spatial.md#semantic-hierarchy-and-dwell).
Unknown parents and cycles yield `invalid-input` at `sourceState.spatialRegions[i].parent...`.

[word-budget]: # (104)

## Exclusions

Record the first match:

1. `modality-range` for missing or exceeded range when named solely by `space-contents`, `nearby-peer` or `ancestor-space`.
2. `declared-occlusion` for matching observer and modality.
3. `inattentive` (detail `none`) for matching `attention`, unique per `{observerId, modality}`. Participants (`direct-target` and `event-actor`) are exempt.
4. `privacy-excluded` for access `deny`.
5. `viewer-unsubscribed` for unsubscribed viewers.

Access `reduce` retains `reduced` detail with `privacy-reduced`.
Viewers never receive perceptions. Their client-interest inputs determine
[per-socket audiences](../../../docs/protocols/realtime-projection.md#server-decided-audiences).

[word-budget]: # (72)

## Rain and declared ranges

Optional `weatherRanges` entries are `{modality, rainIntensity, range}`, one per sight,
sound or smell. Thresholds are integer basis points (1–10000). Ranges are nonnegative
safe integers capped by the declared base range.

Matches require canonical `WorldState`. Range shortens if either endpoint meets the
threshold after protection. Characters use their covering `locationId` shelter.
Anchors use the strongest cover at their pose. Ordinary exceptions apply.

[word-budget]: # (66)

## Refusals

Frozen `{code, path, check?}`, not thrown.

| Code | Path | Check |
|---|---|
| `invalid-input` | `event`, `sourceState`, `policy` or the offending field | none |
| `unsupported-input` | `event.type`, `event.modality`, `policy.modalities[i].modality`, `policy.occlusions[i].modality`, `policy.attention[i].modality` | none |
| `unknown-event-version` | `event.version`, `policy.version` | none |
| `revision-conflict` | `event.sourceRevision` | `perception.source-revision@1` |
| `precondition-failed` | `event.actorId`, `event.targetId`, `policy.subscribers[i].observerId`, `policy.occlusions`, `policy.attention`, `policy.access` (names an unknown observer) | `perception.observer@1` |
| `precondition-failed` | `event.spaceId` (no entity is in that space) | `perception.space@1` |
| `precondition-failed` | `event.regionIds[i]` | `perception.region@1` |
| `handler-failed` | `resolver` (any other exception) | `perception.resolver@1` |

The `perception` section of [evidence reports](evidence.md#evidence-report-files) uses stream `perception` (seed `perception-audience-v1`).

[Deeds](deeds.md#the-belief) form beliefs, local [confrontation outcomes](../../simulator/docs/in-page-host.md#local-confrontations) resident-only episodes.

[word-budget]: # (120)

## Shared loads

Resolve a lift or set-down where the load stands and a carry at both ends. Only a lit view
through the resident’s own senses identifies the bearers and load. A listener without that
view hears an indistinct noise. Examination and failed attempts are silent gestures.

[word-budget]: # (49)

## Anchored observers and sound through exits

`resolveAnchoredPerception(state, source, policy, anchor)` uses post-event state, authorized
space, non-entity observer id and combined source/reader ceiling. `none` suppresses perception,
`reduced` omits participants. Bystanders cannot receive directed events. An anchor may supply its own pose. Otherwise it stands at
the origin in the first occupant's frame, using the subject's frame for empty rooms. Anchors share character
resolution, writing no drafts.

`perceptionPolicyOf` derives `soundNeighbors` from visitor rooms. Physical sound and sight-based
`containment.removed` impacts travel one outgoing exit between open rooms. Each exit costs
one range unit. The effective sound range must be declared and positive after weather adjustments. Occlusion, attention and access apply.
Remote listeners hear reduced sound with reason `nearby-peer`. `heardIn` identifies their room even when
inattentive. Worlds without visitor policies are unchanged.

A map of rooms to ways out lets a [visitor's sound](../../../docs/protocols/visitor-anchors.md#sounds) carry
further. Subscribing brings none.

[word-budget]: # (145)

## Event delivery

Cognition, visitors and elements narrow a canonical world before resolving.
The entity index tracks rooms and pose bounds by frame, including whole walking
paths. Range queries include possible region and ancestor witnesses. Participants,
containers, subscribers and reachable rooms enter separately. Exact event-time
poses and the same policy decide delivery. The diagnostic `resolveAudience`
still explains exclusions across the full input.

[word-budget]: # (65)
