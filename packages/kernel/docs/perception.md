# Perception and audiences

The pure `resolveAudience(event, sourceState, policy, options?)` uses
`clockgrove-audience-resolver@3`. It returns `{ok: true, value}` or `{ok: false, error}`.
A mismatched event `sourceRevision` yields `revision-conflict`. Hashes exclude injected `spatialIndexFactory`.

## Inputs

| Input | Exact keys |
|---|---|
| `event` | `version` (1), `type` (a perceivable movement, containment, object or resource event), `eventId`, `modality`, `sourceRevision` (bigint), `spaceId`, `actorId`, `targetId` (actor or target required), `regionIds` |
| `policy` | `version` (3), `modalities` (declared integer ranges), `occlusions`, `attention`, `access` (`deny` or `reduce` per observer), `subscribers`, `viewers` |

Modalities: `sight`, `sound`, `smell`, `touch`, `social`, `system`, `interpreted`. Policy version 2, without `attention`, is also accepted.

## Output

Deep-frozen deterministic lists sorted by observer id:

- `perceptions` per included world observer, with SHA-256 `hash` over canonical resolver
  version, event identity, observer, modality, detail and reason.
- `reasons` per candidate supply outcome, code, all sources, detail and reduction.
- `clientInterest` contains subscribed viewer inputs and hash.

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

The subject (actor, otherwise target) occupies `placeOf` its pose. `regionAncestors` follows
[region parents](../../domain/docs/spatial.md#semantic-hierarchy-and-dwell).
Unknown parents and cycles yield `invalid-input` at `sourceState.spatialRegions[i].parent...`.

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

## Rain and declared ranges

Optional `weatherRanges` entries are `{modality, rainIntensity, range}`, one per sight,
sound or smell. Thresholds are integer basis points (1–10000). Ranges are nonnegative
safe integers capped by the declared base range.

Matches require canonical `WorldState`. Range shortens if either endpoint meets the
threshold after protection. Characters use their covering `locationId` shelter.
Anchors use the strongest cover at their pose. Ordinary exceptions apply.

## Refusals

Frozen `{code, path, check?}`, never thrown.

| Code | Path | Check |
|---|---|
| `invalid-input` | `event`, `sourceState`, `policy` or the offending field | none |
| `unsupported-input` | `event.type`, `event.modality`, `policy.modalities[i].modality`, `policy.occlusions[i].modality`, `policy.attention[i].modality` | none |
| `unknown-event-version` | `event.version`, `policy.version` | none |
| `revision-conflict` | `event.sourceRevision` | `perception.source-revision@1` |
| `precondition-failed` | `event.actorId`, `event.targetId`, `policy.subscribers[i].observerId`, `policy.occlusions`, `policy.attention`, `policy.access` (names an unknown observer) | `perception.observer@1` |
| `precondition-failed` | `event.spaceId` (no entity is in that space) | `perception.space@1` |
| `precondition-failed` | `event.regionIds[i]` | `perception.region@1` |
| `handler-failed` | `resolver` (any non-refusal exception) | `perception.resolver@1` |

The `perception` section of [evidence reports](evidence.md#evidence-report-files) uses stream `perception` (seed `perception-audience-v1`).

Local [confrontation outcomes](../../simulator/docs/in-page-host.md#local-confrontations) form resident-only episodes.

## Anchored observers and sound through exits

`resolveAnchoredPerception(state, source, policy, anchor)` uses post-event state, authorized
space, non-entity observer id and combined source/reader ceiling. `none` suppresses perception,
`reduced` omits participants. Bystanders cannot receive directed events. An anchor may supply its own pose. Otherwise it stands at
the origin in the first occupant's frame, using the subject's frame for empty rooms. Anchors share character
resolution without writing drafts.

`perceptionPolicyOf` derives `soundNeighbors` from visitor rooms. Physical sound and sight-based
`containment.removed` impacts travel one outgoing exit between open rooms. Room frames may differ, so the exit itself costs
one range unit. The effective sound range must be declared and positive after weather adjustments. Occlusion, attention and access apply.
Remote listeners hear only reduced sound with reason `nearby-peer`. `heardIn` identifies their room even when
inattentive. Local modality and worlds without visitor policies remain unchanged.

## Visitor senses

Supply the persona and its timeline's `VisitorSenses` to `lookAsVisitor`, and include the
visitor map in the final argument to `resolveAnchoredPerception`. A `dark` room blocks
sight unless an exposed burning source is there or its room lists this neighbour in
`lights`. Light does not propagate again. Pass the current world state with the observer
to `decideVisitorAction`. In darkness it allows a `lit` exit or a previously crossed
pair of rooms in either direction, subject to ordinary entry checks.

`decideVisitorSense` lights or extinguishes a local loose or personally held `light`.
Listening and touching find local things marked with the matching `discoverBy`.
Record the returned facts and successful crossings with their persona. Fold them with
`replayVisitorSense` from `emptyVisitorSenses`. Keep these canonical facts private.
Use `resolveVisitorTarget` for public names and handles before mobility or use decisions.
Pass the same senses to those decisions. Protected handles use the entity's position
in the installed policy. While lit, members of a `group` share a collective description
and cannot be targeted individually.

For `standingSounds`, `audibleStandingSounds` follows outgoing exits through accessible
rooms up to the declared radius. Compare sets of `burningSpaces` immediately before
and after each act with `standingSoundChanges`. Any flame in a room listed in
`silentWhenBurningIn` silences the sound. Supply post-act listener locations and the
causing command ID. The result gives one fact per change and listener in policy then
persona order. The command owner must journal these facts and deliver only each
listener's own text. Walking into range alone does not change the sound.
