# Context ingestion

A principal submits text, a PDF or a voice memo with scope, privacy, authority, retention and refresh
policy. Grant checks precede immutable encrypted storage and durable processing. After coverage verification, published [chunks](#chunks)
are searchable attributed evidence with exact source spans. Packs admit weather reports through
[captured observations](captured-observations.md).

## Request

`POST /v1/runtime/ingestion/requests` requires `runtime:world-ingest` (`WORLD_INGEST_GRANT`,
`packages/application/src/capability-registry.ts`), never implied by another grant or actor capability.

```json
{
  "version": 1,
  "tenantId": "…", "worldId": "…", "timelineId": "…", "spaceId": "…",
  "targetSpaceIds": ["…"],
  "privacyClass": "conversation",
  "authorityMode": "participant-testimony",
  "retention": "durable",
  "refresh": "none",
  "clientRequestKey": "upload-1",
  "source": { "mediaType": "text/plain", "contentBase64": "…" }
}
```

| Field | Values |
| --- | --- |
| `tenantId`…`spaceId` | The requester's membership scope |
| `targetSpaceIds` | 1 to 16 distinct spaces of the same world timeline, or `[]` when `targetWorld: true` |
| `targetWorld` | Optional boolean, default `false`. `true` targets the world timeline, without individual space targets. The requester must hold committed membership admitting the class in every space registered in `timeline_partitions` of that world timeline. |
| `privacyClass` | `private_cognition`, `conversation` or `operator_evidence`. `credential` and `public_scene` are refused (400); `public_scene` bytes would be stored unencrypted. |
| `authorityMode` | `unverified-artifact`, `participant-testimony`, `actor-directed-message`, `creator-reference` or `trusted-external-observation`. The last two need `runtime:world-operate`. |
| `retention` | `durable` or `ephemeral`; decides only whether the source is later `retired` ([ends](#ends)) |
| `refresh` | `none` or `supersede`; decides only whether it is later `superseded` |
| `clientRequestKey` | 1 to 128 characters of `[A-Za-z0-9._:-]` |
| `source.mediaType` | `text/plain`, `text/markdown` (valid UTF-8), `application/pdf` (starts `%PDF-`), `audio/ogg` (Opus) or `audio/mp4` (AAC) |

Sources are bounded to 20 MiB (20,971,520 decoded bytes); `INGESTION_MAX_REQUEST_BYTES` allows their
base64 plus 64 KiB. After session verification, the route reads within that bound and parses once.
Oversized Content-Length or streamed bodies answer 413 before parsing or grant checks. Counted memory
bounds are about 56 MB for the route and 100 MB for storage, below a Worker's 128 MB.

The route needs `ARTIFACT_KEYRING` and `ARTIFACTS_BUCKET`.

| Status | Body | When |
| --- | --- | --- |
| 202 | `{ "requestId", "state" }`, plus `rejectionReason` when rejected, `failedStep` when failed, and a typed `failureReason` for coverage or transcription | Recorded as `requested`, or an exact repeat answered with its current state |
| 400 | `invalid_ingestion_request` | Malformed body, or class `credential` or `public_scene` |
| 401 | `authentication_refused` | No verified session |
| 403 | `authorization_refused` | No live `runtime:world-ingest` membership in the request's scope |
| 409 | `ingestion_request_conflict` | Same request ID, different body |
| 413 | `source_too_large` | Over 20 MiB, or a body over `INGESTION_MAX_REQUEST_BYTES` |
| 415 | `unsupported_media_type` | Another media type, or bytes that are not the declared type |
| 429 | `inspection_rate_limited` | The caller's inspector audit limit is spent while its refusal is recorded |
| 429 | `world_source_limit_reached` | The world holds 1,000 open (`requested` to `coverage_verified` or `observation_recorded`) or `available` requests |
| 500 | `runtime_action_failed` | A server failure |
| 503 | `inspector_unavailable` | No `ARTIFACT_KEYRING` or `ARTIFACTS_BUCKET`, or PostgreSQL down |

Refusals write no ingestion row. Recording precedes Workflow startup, so even a 500/503 may follow
a commit. Repeating the body safely returns current progress and restarts the run; the cron sweep
also restarts it after 15 minutes without progress.

Every 403 is audited in `clockgrove.inspector_accesses` with subject `ingestion`, decision `deny`,
scope and reason. The insert policy (`ingestion_requester_admitted`) requires committed membership
without an `actor` role.

The request ID is `ingestion:` and the SHA-256 of the length-framed principal, world, source SHA-256,
timeline, space, sorted target spaces and client request key. A world target appends a final
length-framed `world` marker.

A class outside the requester's ceiling is recorded using a transaction-local ceiling extension,
limited to that class and request. The authority decision keeps the real ceiling; policy rejects
the request and clears its bytes.

## Deletion

`POST /v1/runtime/ingestion/deletions` orders one source deleted:

```json
{ "version": 1, "tenantId": "…", "worldId": "…", "timelineId": "…", "spaceId": "…", "requestId": "ingestion:…" }
```

Only its requester may delete a source, through live committed `runtime:world-ingest` membership,
never as an actor (`clockgrove.ingestion_deletion_admitted`). Operators cannot delete others' sources.
Deletion requires `available`, or `failed` with an artifact. One immutable `ingestion_deletions` row
per request records the order, receipt (`trusted:ingestion:<request>:deletion`) and allowing decision.
The route starts or restarts its Workflow; settling deletes it regardless of retention ([ends](#ends)).

| Status | Body | When |
| --- | --- | --- |
| 202 | `{ "requestId", "state" }` | Recorded, or a repeat answered with the current state |
| 400 | `invalid_ingestion_deletion` | Malformed body, or a `requestId` not `ingestion:` and 64 hex |
| 401 | `authentication_refused` | No verified session |
| 403 | `authorization_refused` | No live `runtime:world-ingest` membership in scope, or held only as an actor |
| 404 | `ingestion_request_not_found` | No request of the caller's at that ID and scope |
| 409 | `ingestion_request_not_deletable` | Any state but `available`, or `failed` without a stored artifact |
| 429 | `inspection_rate_limited` | The caller's inspector audit limit is spent while its refusal is recorded |
| 500 | `runtime_action_failed` | A server failure |
| 503 | `inspector_unavailable` | No `ARTIFACT_KEYRING` or `ARTIFACTS_BUCKET`, or PostgreSQL down |

Each 403 is audited as for requests. The order commits before the Workflow starts, so repeating the
body is safe, and the sweep restarts the run after 15 minutes.

## Lifecycle

```text
requested → policy_validated → artifact_stored → extracted → chunked → indexed → coverage_verified → available
coverage_verified → observation_recorded → available  (trusted-external-observation)
requested → rejected
requested | policy_validated | artifact_stored | extracted | chunked | indexed | coverage_verified → failed
available → superseded | retired | deleted
artifact_stored | extracted | chunked | indexed | coverage_verified | failed → deleted
```

The requester writes `requested`; `IngestionWorkflow`, as `system:world:<world>`, writes subsequent
`ingestion_events` transitions, each with receipt `trusted:ingestion:<request>:<state>` and an allowing
decision. Transitions write no world event, schedule or dispatch.

- **policy** writes `policy_validated` or `rejected`. PostgreSQL decides from the requester's live,
  committed membership (`clockgrove.ingestion_policy_refusal`), and refuses `policy_validated`
  whenever it names a reason:

  | Reason | When |
  | --- | --- |
  | `ingest_grant_not_held` | The requester no longer holds `runtime:world-ingest` in scope, or holds it only as an actor |
  | `privacy_class_not_granted` | The class is not in the requester's membership ceiling |
  | `authority_mode_not_granted` | An operator mode without `runtime:world-operate` |
  | `target_scope_not_readable` | A target space where no committed membership's ceiling holds the class; for a world target, any registered space of that world timeline without such membership |
  | `world_source_limit_reached` | The world has 1,000 live sources; the route's 429 normally prevents this |

- **store** keeps the staged bytes in the artifact store, encrypted (`aes-256-gcm-v1`).
  - The artifact ID is `ingestion-source:<source sha256>:<digest>`. The digest is the first 32 hex of
    the SHA-256 of the length-framed `clockgrove-ingestion-artifact-v3`, world, timeline, space and
    class.
  - The stored class is `durable`; the stored media type is `application/pdf` for bytes starting
    `%PDF-`, the validated audio container type for a voice memo, else `text/plain`. Each request keeps its own declared media type and retention.
  - After `n` tombstones of that ID, the step stores generation `<artifact id>:<n+1>`.
  - Identical bytes and scope reuse one bucket object without another put.
  - Leaving `policy_validated` clears the staged bytes.
- **extract** reads the stored artifact and records `extracted` with the extractor, its version and
  the extractable characters (non-whitespace code points of the extracted text).
- **chunk** reuses the recorded transcript for audio (documents extract again with the recorded version), splits the text ([chunks](#chunks)) and records
  `chunked` with every chunk in one transaction.
- **index** sends missing chunk references to `cognitive-indexing` in batches of up to 100. The
  system principal indexes each request, ordinal, chunk hash and index version once. PostgreSQL
  admits `indexed` when every chunk has a projection row.
- **coverage** uses PostgreSQL's `clockgrove.ingestion_coverage_met`: at least 0.95 of extractable
  characters (`INGESTION_COVERAGE_FLOOR`) records `coverage_verified`; otherwise `failed` with step
  and reason `coverage`. PostgreSQL refuses contradictory moves. Empty text is covered.
- **publish** marks the source `available`.

Steps retry 3 times with exponential backoff from 1 s. Index retries start at 10 s to allow the
Queue batch to arrive. Exhausted retries record `failed`; a new `clientRequestKey` retries the
request. Workflow steps re-read the state and resume from a committed transition after a lost reply.

Interrupted or racing puts can leave unreferenced sealed objects (at most 20 MiB) under
`durable/<tenant>/sha256/`; nothing removes them. Exhausted post-put transition retries record
`failed` with the artifact ID.

Workflow IDs frame tenant and request ([runtime runbook](../runbooks/runtime.md)); repeating an open
request restarts errored, terminated or completed instances. The cron sweep (`open_ingestion_requests`,
`reconcileOpenIngestion`) picks 25 requests stalled for 15 minutes: open requests and `available` or
`failed` requests due to end. `ingestion_reconcile_picks` stamps picks; least-recently-picked ordering
prevents starvation.

### Ends

Every run ends by **settling** `available`, `failed`, `superseded`, `retired` or `deleted` requests
(3 retries). One transaction moves the request, artifact-sharing requests and refresh siblings to
ends permitted by `clockgrove.ingestion_end_due`, each with receipt, decision and event, then tombstones
unreferenced artifacts. The guard refuses other ends.

| End | When |
| --- | --- |
| `deleted` | A deletion order names any request citing the same artifact. Requests of different principals share an artifact when their bytes and scope match, so one order moves every request citing it from `artifact_stored` to `available`, or `failed` (index `ingestion_requests_artifact`). An observation recorded before the order first settles its proposal outcome. |
| `superseded` | `refresh: "supersede"`, and a newer request with the same principal, world, timeline, space, target spaces, world-target flag, class and `clientRequestKey` is `available` |
| `retired` | `retention: "ephemeral"` and `available` for 30 days, the `retention.artifactDays` of `infra/environments/*.json`. A `durable` source is never retired. |

Settling never writes `failed`. When its retries run out the instance errors and the sweep restarts
it.

A request's chunks and search rows are deleted in the transaction that moves it to `failed` or any
end. An ended request's recorded transcript is cleared in that same transaction; its receipt keeps
only the transcript hash. A late Queue delivery leaves them erased.

The world's system principal calls `tombstone_ingestion_artifact` once no `artifact_stored` through
`available` request cites an artifact. Its `artifact_tombstones` entry forbids reads
(`ArtifactTombstonedError`) and puts. Settling erases bucket bytes after commit and on replay.
`ingestionArtifactStore` uses inline limit 0: every source is a bucket object. Append-only
`artifact_references`, request history, events and hashes remain.

## Chunks

A chunk (`clockgrove.ingestion_chunks`) is a span of one request's extracted text. It records the
request's artifact ID and source SHA-256, the extractor and its version, its byte range
`[byte_start, byte_end)`, the 1-based page for a PDF, its content, the SHA-256 of that content's UTF-8
bytes and the non-whitespace characters it covers. PostgreSQL checks that the range's length and the
hash match the content.

| Media type | Extractor | Byte range into |
| --- | --- | --- |
| `text/plain`, `text/markdown` | `clockgrove-utf8` version `1`: the bytes themselves | The source bytes |
| `application/pdf` | `unpdf` version `2.2.3`, one text per page | The UTF-8 text the extractor gives for that page |

Re-reading the stored artifact at the range (a PDF: its page, extracted by the recorded version)
gives bytes whose SHA-256 is the chunk's. A PDF's text lives in compressed content streams, so no
range of the file itself holds it.

Document splitting deterministically packs paragraphs (maximal runs of nonblank lines) into spans
of at most 2,000 code points. Longer paragraphs split at the last whitespace before 2,000, otherwise
at 2,000. Paragraphs containing PostgreSQL-incompatible U+0000 remain uncovered.

Only the world's system principal writes immutable chunks for an `extracted` request, citing its
artifact, hash and recorded extractor. Only it reads them; failure or ending deletes them.

`clockgrove.source_search_candidates` ranks `cognitive_search` rows of kind `source` after checking
the source is available and the reader has committed membership in the requested target space
(or the requested space for a world-target source),
world and timeline, with both privacy ceilings admitting its class. Each result names its request,
chunk ordinal, index version and chunk hash. Turn-time retrieval remains a separate path.

## Voice memos

Issue #546 caps voice memos at ten minutes (600,000 ms). Before recording, pinned `music-metadata`
13.0.5 admits one complete Ogg Opus or MP4 AAC audio track. Unknown duration, other tracks and
malformed media return `unsupported_media_type` (415). An encoded or presentation duration over
the limit returns `audio_too_long` (413). Citations stay within playback time.

Live extraction uses `elevenlabs/scribe-v2` through AI SDK 7.0.187 and Gateway 4.0.160, with the
same `AI_GATEWAY_API_KEY` as decisions. ElevenLabs word timestamps are requested; speaker identification
and audio-event tagging are disabled. Without credentials, `scripted-transcription` version `1`
returns a fixed demonstration transcript. CI supplies finite scripted replies. Neither claims live
transcription.

The extract transaction records words, millisecond timings, transcriber model, adapter version and
extractable character count. Serialized transcripts use the existing 20 MiB payload ceiling.
Chunking and replay read committed transcripts without model calls. Provider failures, missing
timestamps or invalid timing exhaust existing Workflow retries, then record `failed` at `extract`
with reason `transcription_unavailable`. Audio stays encrypted and readable; a new `clientRequestKey`
retries transcription while reusing those bytes.

Words joined with single spaces form spans of at most 30,000 ms or 2,000 Unicode code points.
Byte ranges address this recorded text. Each chunk records `start_ms`, `end_ms`, audio SHA-256,
transcriber model/version, its own text SHA-256 and source `authority_mode`. Integral word timestamps
must be ordered within ten minutes; any word exceeding either span bound fails extraction.
PostgreSQL enforces span bounds, hashes and authority provenance. Testimony such as “the mayor is dead”
remains retrievable testimony and changes no world event, belief or graph fact.

Once a text/document source is `available`, the optional `graph-extract` workflow step runs under
system world authority with its pack policy. This step preserves lexical availability when models
are disabled. The exported `runSourceGraphExtraction` runtime operation can re-run an available
source when routes return; a completed recorded output bypasses text extraction and model calls.
See [text extraction into the graph](world-graph.md#text-extraction).
