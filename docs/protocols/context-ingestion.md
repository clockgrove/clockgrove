# Context ingestion

A principal hands a world a source (a text or PDF file) with a declared scope, privacy class,
authority mode, retention and refresh policy. The source is checked against the requester's grants,
stored as an immutable encrypted artifact, and processed durably. Its [chunks](#chunks) trace to
exact spans and become searchable after coverage verification and publication. Ingestion records
attributed evidence. A captured external observation can propose a weather command through the
world command owner.

## Request

`POST /v1/runtime/ingestion/requests` needs `runtime:world-ingest` (`WORLD_INGEST_GRANT`,
`packages/application/src/capability-registry.ts`). It is a runtime grant: no actor capability
carries it, and no other grant implies it.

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
| `targetSpaceIds` | 1 to 16 distinct spaces of the same world timeline |
| `privacyClass` | `private_cognition`, `conversation` or `operator_evidence`. `credential` and `public_scene` are refused (400); `public_scene` bytes would be stored unencrypted. |
| `authorityMode` | `unverified-artifact`, `participant-testimony`, `actor-directed-message`, `creator-reference` or `trusted-external-observation`. The last two need `runtime:world-operate`. |
| `retention` | `durable` or `ephemeral`; decides only whether the source is later `retired` ([ends](#ends)) |
| `refresh` | `none` or `supersede`; decides only whether it is later `superseded` |
| `clientRequestKey` | 1 to 128 characters of `[A-Za-z0-9._:-]` |
| `source.mediaType` | `text/plain`, `text/markdown` (valid UTF-8) or `application/pdf` (starts `%PDF-`) |

A source is at most 20 MiB (20,971,520 decoded bytes). The route reads at most
`INGESTION_MAX_REQUEST_BYTES` (the base64 of 20 MiB plus 64 KiB). A longer body, by Content-Length or
as it streams, answers 413 before parsing or the grant check. The body is read only after the session
is verified, and parsed once. At the bound the route holds about 56 MB and the store step about
100 MB, under a Worker isolate's 128 MB; these are counted, not measured.

The route needs `ARTIFACT_KEYRING` and `ARTIFACTS_BUCKET`.

| Status | Body | When |
| --- | --- | --- |
| 202 | `{ "requestId", "state" }`, plus `"rejectionReason"` when `rejected`, and when `failed` `"failedStep"` (`policy`, `store`, `extract`, `chunk`, `index`, `coverage`, `observe` or `publish`) and, for a coverage shortfall, `"failureReason": "coverage"` | Recorded as `requested`, or an exact repeat answered with its current state |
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

A refused request writes no ingestion row. The row commits before the Workflow starts, so a 500 or
503 may follow a recorded request. Repeating the same body is safe: it answers the same request and
starts its run. The cron sweep also starts it after 15 minutes without a move.

Repeating the body reads the outcome, including any `rejectionReason` or `failedStep`.

Each 403, from the authorizer or the insert policy (`ingestion_requester_admitted`, which also
requires a committed membership and no `actor` role), is audited in `clockgrove.inspector_accesses`:
subject `ingestion`, decision `deny`, the requested scope and the reason.

The request ID is `ingestion:` and the SHA-256 of the length-framed principal, world, source SHA-256,
timeline, space, sorted target spaces and client request key.

A class outside the requester's ceiling is still recorded at that class. The transaction adds only
that class to the session's ceiling, for its own write and read. The authority decision records the
real ceiling, and the policy step then rejects the request and clears the bytes.

## Deletion

`POST /v1/runtime/ingestion/deletions` orders one source deleted:

```json
{ "version": 1, "tenantId": "…", "worldId": "…", "timelineId": "…", "spaceId": "…", "requestId": "ingestion:…" }
```

Only the request's own requester may order it, with a live, committed `runtime:world-ingest`
membership of its scope, not as an actor (`clockgrove.ingestion_deletion_admitted`). Operators cannot
delete other principals' sources. A request is deletable when `available`, or `failed` with a stored
artifact.

The order is one immutable row in `clockgrove.ingestion_deletions` (at most one per request). It is
written with an attributed command receipt (`trusted:ingestion:<request>:deletion`) and its allowing
authority decision. The route then starts or restarts the request's Workflow, whose settle step moves
it to `deleted` ([ends](#ends)), whatever retention was declared.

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

The requester writes `requested`. The `IngestionWorkflow`, as `system:world:<world>`, writes every
later transition. Each transition is one row in `clockgrove.ingestion_events`, written with an
attributed command receipt (`trusted:ingestion:<request>:<state>`) and its allowing authority
decision. The transitions themselves write no world event, schedule or dispatch.

- **policy** writes `policy_validated` or `rejected`. PostgreSQL decides from the requester's live,
  committed membership (`clockgrove.ingestion_policy_refusal`), and refuses `policy_validated`
  whenever it names a reason:

  | Reason | When |
  | --- | --- |
  | `ingest_grant_not_held` | The requester no longer holds `runtime:world-ingest` in scope, or holds it only as an actor |
  | `privacy_class_not_granted` | The class is not in the requester's membership ceiling |
  | `authority_mode_not_granted` | An operator mode without `runtime:world-operate` |
  | `target_scope_not_readable` | A target space where no membership's ceiling holds the class |
  | `world_source_limit_reached` | The world has 1,000 live sources; the route's 429 normally prevents this |

- **store** keeps the staged bytes in the artifact store, encrypted (`aes-256-gcm-v1`).
  - The artifact ID is `ingestion-source:<source sha256>:<digest>`. The digest is the first 32 hex of
    the SHA-256 of the length-framed `clockgrove-ingestion-artifact-v3`, world, timeline, space and
    class.
  - The stored class is `durable`; the stored media type is `application/pdf` for bytes starting
    `%PDF-`, else `text/plain`. Each request keeps its own declared media type and retention.
  - After `n` tombstones of that ID, the step stores generation `<artifact id>:<n+1>`.
  - A stored artifact with the same bytes is reused without a put, so identical bytes and scope
    write one bucket object.
  - Leaving `policy_validated` clears the staged bytes.
- **extract** reads the stored artifact and records `extracted` with the extractor, its version and
  the extractable characters (non-whitespace code points of the extracted text).
- **chunk** extracts again with the recorded version, splits the text ([chunks](#chunks)) and records
  `chunked` with every chunk in one transaction.
- **index** sends missing chunk references to `cognitive-indexing` in batches of up to 100. The
  system principal indexes each request, ordinal, chunk hash and index version once. PostgreSQL
  admits `indexed` when every chunk has a projection row.
- **coverage** records `coverage_verified` when the chunks cover at least 0.95 of the extractable
  characters (`INGESTION_COVERAGE_FLOOR`, policy). Below it the request ends `failed` with step and
  reason `coverage`. PostgreSQL decides from the chunk rows (`clockgrove.ingestion_coverage_met`) and
  refuses either move the other way. A source with no extractable characters is covered.
- **publish** marks the source `available`.

Steps retry 3 times with exponential backoff from 1 s. Index retries start at 10 s to allow the
Queue batch to arrive. Exhausted retries record `failed`; a new `clientRequestKey` retries the
request. Workflow steps re-read the state and resume from a committed transition after a lost reply.

A put can leave an unreferenced bucket object: an attempt killed between the bucket write and the row
insert, or two store steps racing on the same missing artifact. Each is one sealed copy, at most
20 MiB, under `durable/<tenant>/sha256/`; nothing removes it. A store step whose put committed but
whose `artifact_stored` transition failed every attempt records `failed` with the artifact ID.

A request's Workflow instance ID frames its tenant and request ID
([runtime runbook](../runbooks/runtime.md)). A repeat of an open request restarts an instance that
errored, terminated or completed. The cron sweep (`clockgrove.open_ingestion_requests`,
`reconcileOpenIngestion`) restarts each request no step has moved for 15 minutes, 25 a run: open
requests, and `available` or `failed` ones whose end is due. Each pick is stamped in
`clockgrove.ingestion_reconcile_picks`, and the least recently picked go first, so stuck requests
never starve newer ones.

### Ends

Every run ends with one **settle** step (retried 3 times) for a request in `available`, `failed`,
`superseded`, `retired` or `deleted`. In one transaction it moves this request, the requests citing
its artifact and its refresh siblings to each end that `clockgrove.ingestion_end_due` names. Each move
has its receipt, decision and event. It then tombstones each artifact no live request cites. The
guard refuses an end the function does not name.

| End | When |
| --- | --- |
| `deleted` | A deletion order names any request citing the same artifact. Requests of different principals share an artifact when their bytes and scope match, so one order moves every request citing it from `artifact_stored` to `available`, or `failed` (index `ingestion_requests_artifact`). An observation recorded before the order first settles its proposal outcome. |
| `superseded` | `refresh: "supersede"`, and a newer request with the same principal, world, timeline, space, target spaces, class and `clientRequestKey` is `available` |
| `retired` | `retention: "ephemeral"` and `available` for 30 days, the `retention.artifactDays` of `infra/environments/*.json`. A `durable` source is never retired. |

Settling never writes `failed`. When its retries run out the instance errors and the sweep restarts
it.

A request's chunks and search rows are deleted in the transaction that moves it to `failed` or any
end. A late Queue delivery leaves them erased.

An artifact is tombstoned (`clockgrove.artifact_tombstones`, via
`clockgrove.tombstone_ingestion_artifact`, by the world's system principal) once no request from
`artifact_stored` to `available` cites it. The store then refuses every read with `ArtifactTombstonedError`,
and any put at its ID. The settle step erases the bucket object after the tombstone commits, and
again on every replay. `clockgrove.artifact_references` stays append-only, so the row and its content
hash remain. The Workflow's store (`ingestionArtifactStore`, inline limit 0) keeps every source as a
bucket object. Each ended request's history, events and source hash stay.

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

Splitting is deterministic. A paragraph is a maximal run of lines that are not blank. Paragraphs are
packed in order into a chunk while its span, from the first paragraph's start to the last's end, is
at most 2,000 code points. A longer paragraph is cut into chunks of its own at the last whitespace
before 2,000 code points, or at 2,000 when there is none. A paragraph holding U+0000, which a
PostgreSQL `text` cannot store, is left out, uncovered.

Chunks are a projection of the source and the extractor version. Only the world's system principal
writes them, for its request in `extracted`, citing the request's artifact, hash and recorded
extractor; only it reads them; it deletes them once the request has failed or ended. They are never
updated.

`clockgrove.source_search_candidates` ranks `cognitive_search` rows of kind `source` after checking
the source is available and the reader has committed membership in the requested target space,
world and timeline, with both privacy ceilings admitting its class. Each result names its request,
chunk ordinal, index version and chunk hash. Turn-time retrieval remains a separate path.


## Captured external observations

A pack can declare one `clockgrove.external-observation-policy` in its `policies` resources.
The captured weather adapter is version 1 and applies to live timelines. The adapter principal
holds `runtime:world-ingest` and `runtime:world-operate` in the source scope. A report is a
`text/plain` UTF-8 JSON fixture of at most 4,096 bytes. The fixture below records 7,200 basis points of rain intensity.

```json
{"schemaVersion":1,"adapterId":"fixture.weather-capture","sourceId":"fixture.weather-mast","observedAt":"2026-01-01T00:00:04.000Z","rainIntensity":7200}
```

The installed policy binds the adapter version, source and authenticated principal. The policy below admits reports from one captured weather mast.

```json
{"type":"clockgrove.external-observation-policy","schemaVersion":1,"adapterId":"fixture.weather-capture","adapterVersion":1,"sourceId":"fixture.weather-mast","principalId":"principal-captured-weather","maxAgeMs":3000,"timeMapping":"pack-clock"}
```

After coverage, the world system writes `observation_recorded`. Its observation cites the
raw artifact ID and SHA-256 and records rain intensity (0–10,000 basis points), the report's UTC
millisecond timestamp, the persisted request arrival, source ID and adapter version. Its observation
ID hashes the adapter ID, source ID, observed timestamp and raw SHA-256. The `pack-clock` mapping
records the installed pack digest, the observation and clock resource references, the wall and
simulation epochs, and the rate. It maps the observation to
`simulationEpoch + (observedAt - wallEpoch) × rate` in simulation milliseconds, clamped to the
simulation time range. Reports from a mismatched adapter or source, or later than arrival, fail at
`observe`.

Age is measured at request arrival. An observation older than `maxAgeMs` is recorded as
`stale` and generates no proposal. For fresh evidence, the Workflow proposes
`world.weather.set` version 2 with the observed intensity. The command applies at the current
effective simulation time through the ordinary world command owner. The owner's receipt and event
use the adapter's principal and membership, which currently needs `runtime:world-command`.
The chosen interpretation and accepted or refused outcome cite the normalized observation
separately from the evidence. A refused proposal leaves the world unchanged.

The command ID is derived from the observation ID and command scope. A lost response resumes from
the recorded observation and reuses the existing command receipt. If publication exhausts its
retries with an uncertain result, the request stays in `observation_recorded` for the sweep.
Replay uses the recorded mapping and world events. No live provider is contacted.
