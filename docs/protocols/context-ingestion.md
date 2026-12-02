# Context ingestion

A principal hands a world a source, a text or PDF file, with a declared scope, privacy class,
authority mode, retention and refresh policy. The source is checked against the requester's grants,
stored once as an immutable artifact, and moves through a durable lifecycle (Wave 6 RW-0601, issue
544). Ingestion never writes world events: a source is at most attributed evidence, whatever it
says. Extraction, chunking and indexing are later Objectives.

## Request

`POST /v1/runtime/ingestion/requests` needs the `runtime:world-ingest` grant (`WORLD_INGEST_GRANT`
in `packages/application/src/capability-registry.ts`). It is a runtime grant, not an actor
capability: no actor proposes ingestion, and no other grant implies it. The body is JSON:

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

- `tenantId`…`spaceId` is the requester's membership scope; `targetSpaceIds` are 1 to 16 distinct
  spaces of the same world timeline the source is about.
- `privacyClass` is `private_cognition`, `conversation` or `operator_evidence`. `credential` is
  refused, and so is `public_scene`, because the artifact store keeps `public_scene` bytes
  unencrypted and every ingested source is stored encrypted. A class outside the requester's own
  ceiling is recorded and then `rejected` as `privacy_class_not_granted` (see policy below).
- `authorityMode` is `unverified-artifact`, `participant-testimony`, `actor-directed-message`,
  `creator-reference` or `trusted-external-observation`. The last two need the requester's explicit
  `runtime:world-operate` grant (an operator's), never a participant's.
- `retention` is `durable` or `ephemeral`, recorded on the request; `refresh` is `none` or
  `supersede`. Neither changes how the bytes are stored: the artifact is always of the store's
  `durable` class. They decide only whether the source is later `retired` or `superseded`
  ([ends](#ends)).
- `clientRequestKey` is 1 to 128 characters of `[A-Za-z0-9._:-]`.

Media types are `text/plain`, `text/markdown` (valid UTF-8) and `application/pdf` (starting with
`%PDF-`). A source is at most 20 MiB (20,971,520 decoded bytes). The route reads at most the base64
of 20 MiB plus 64 KiB of body (`INGESTION_MAX_REQUEST_BYTES`): a longer body, by its Content-Length
or as it streams, is answered 413 before it is parsed or the grant is checked. The body is read once,
after the session is verified (an unauthenticated caller's body is never read), and parsed once; the
scope the authenticator needs is taken from that parse, and the request is never cloned. The base64
is decoded straight into the source bytes and UTF-8 is checked in 64 KiB slices, so at most about two
copies of the body (its bytes and its text, then its text and the parsed base64, then the base64 and
the decoded source) are held at once: about 56 MB at the bound, under a Worker isolate's 128 MB.

The Workflow's store step reads the staged bytes back through `pg`, which returns `bytea` as hex
text: at the bound the row message (about 40 MB), its hex string (about 40 MB) and the parsed 20 MiB
Buffer are held together while it parses, about 100 MB, under 128 MB; the Buffer is used as it is,
not copied. The step then holds the source and either its sealed copy for the put, or the stored
ciphertext and its plaintext for the reuse check (about 60 MB). These are counted, not measured in a
workerd isolate.

The route needs `ARTIFACT_KEYRING` and `ARTIFACTS_BUCKET` (every ingested source is kept in the
bucket); without either it answers 503 `inspector_unavailable`.

Answers:

| Status | Body | When |
| --- | --- | --- |
| 202 | `{ "requestId", "state" }`, plus `"rejectionReason"` when the state is `rejected` and `"failedStep"` (`policy`, `store` or `publish`) when it is `failed` | Recorded (always `requested`), or an exact repeat of a recorded request, answered with the state it holds now |
| 401 | `authentication_refused` | No verified session |
| 400 | `invalid_ingestion_request` | Malformed body, or class `credential` or `public_scene` |
| 403 | `authorization_refused` | No live `runtime:world-ingest` membership in the request's tenant, world, timeline and space (another tenant or world, an unknown space, or a grant withdrawn) |
| 429 | `inspection_rate_limited` | The caller's shared inspector audit limit is spent while its refusal is recorded |
| 429 | `world_source_limit_reached` | The world already holds 1,000 requests that are open (`requested`, `policy_validated`, `artifact_stored`) or `available` |
| 409 | `ingestion_request_conflict` | Same request ID, different body |
| 413 | `source_too_large` | Over 20 MiB, or a body over `INGESTION_MAX_REQUEST_BYTES` |
| 503 | `inspector_unavailable` | No `ARTIFACT_KEYRING` or `ARTIFACTS_BUCKET`, or PostgreSQL down |
| 415 | `unsupported_media_type` | Any other media type, or bytes that are not the declared type |
| 500 | `runtime_action_failed` | A server failure (503 `inspector_unavailable` when it is classed as PostgreSQL unavailable) |

A refused request writes no ingestion row. A 500 or 503 may follow a recorded request: the row
commits before the Workflow is started, so a failure to start it answers 500 (or 503) with the
request already in `requested`. Repeating the same body is safe: it answers the same request and
starts its run, and the cron sweep starts it after 15 minutes without a move.

A repeat of the same body is also how a requester reads its request's end: a `rejected` request
answers its typed `rejectionReason` (`ingest_grant_not_held`, `privacy_class_not_granted`,
`authority_mode_not_granted`, `target_scope_not_readable`, `world_source_limit_reached`), and a
`failed` one the `failedStep` whose retries ran out. A read route is not part of this contract yet.

Each 403, the authorizer's refusal and the insert policy's (`ingestion_requester_admitted`, which also requires a membership already committed and no
`actor` role; reason `runtime-grant-missing`), is audited in `clockgrove.inspector_accesses` with
subject `ingestion`, decision `deny`, the requested tenant, world, timeline and space and the
refusal's reason, as the inspector's routes audit theirs (0102 adds the subject).

The request ID is `ingestion:` and the SHA-256 of the length-framed principal, world, source
SHA-256, timeline, space, sorted target spaces and client request key. A retry with the same body
answers the same request.

A class outside the requester's ceiling is still recorded at that class: the request's transaction
adds only that class to the session's ceiling, for its own write and the read of its own row, and its
authority decision records the requester's real ceiling. The requester supplied the bytes, so nothing
it could not read is shown to it, and the policy step rejects the request, clearing the bytes.

## Deletion

`POST /v1/runtime/ingestion/deletions` orders one source deleted. The body is JSON:

```json
{ "version": 1, "tenantId": "…", "worldId": "…", "timelineId": "…", "spaceId": "…", "requestId": "ingestion:…" }
```

Only the request's own requester may order it, holding a live, committed `runtime:world-ingest`
membership of the request's scope, not as an actor (`clockgrove.ingestion_deletion_admitted`, 0103).
Operators deleting other principals' sources is not part of this contract. A request is deletable
when it is `available`, or `failed` with a stored artifact.

The order is one immutable row in `clockgrove.ingestion_deletions` (at most one per request), written
in the same transaction as an attributed command receipt (`trusted:ingestion:<request>:deletion`) and
its allowing authority decision: the binding of migration 0094. The route then starts (or restarts)
the request's Workflow, whose settle step moves it to `deleted` ([ends](#ends)). The order takes
effect whatever retention the request declared.

Answers:

| Status | Body | When |
| --- | --- | --- |
| 202 | `{ "requestId", "state" }` | Recorded, or a repeat of a recorded order, answered with the state the request holds now |
| 400 | `invalid_ingestion_deletion` | Malformed body, or a `requestId` that is not `ingestion:` and 64 hex |
| 401 | `authentication_refused` | No verified session |
| 403 | `authorization_refused` | No live `runtime:world-ingest` membership in the scope, or held only as an actor |
| 404 | `ingestion_request_not_found` | No request of the caller's at that ID and scope |
| 409 | `ingestion_request_not_deletable` | Any state but `available`, or `failed` without a stored artifact |
| 429 | `inspection_rate_limited` | The caller's shared inspector audit limit is spent while its refusal is recorded |
| 503 | `inspector_unavailable` | No `ARTIFACT_KEYRING` or `ARTIFACTS_BUCKET`, or PostgreSQL down |
| 500 | `runtime_action_failed` | A server failure |

Each 403 is audited in `clockgrove.inspector_accesses` with subject `ingestion`, as the request
route's are. A 500 or 503 may follow a recorded order: the order commits before the Workflow is
started. Repeating the body is safe, and the cron sweep restarts the run after 15 minutes.

## Lifecycle

```text
requested → policy_validated → artifact_stored → available
requested → rejected
requested | policy_validated | artifact_stored → failed
available → superseded | retired | deleted
artifact_stored | failed → deleted
```

The requester writes `requested`. The `IngestionWorkflow`, as the world's system principal
`system:world:<world>`, writes every later transition. Each transition is one row in
`clockgrove.ingestion_events`, naming its principal, and is written in the same transaction as an
attributed command receipt (`trusted:ingestion:<request>:<state>`) and its allowing authority
decision. This is the binding of migration 0094; no world event, schedule or dispatch is written.

- **policy** decides `policy_validated` or `rejected` with a reason. PostgreSQL decides from the
  requester's live, committed membership (`clockgrove.ingestion_policy_refusal`, 0102):
  - `ingest_grant_not_held`: the requester no longer holds `runtime:world-ingest` in the request's
    scope (withdrawn, revoked or not yet committed), or now holds it only as an actor;
  - `privacy_class_not_granted`: the class is not in the requester's membership ceiling;
  - `authority_mode_not_granted`: an operator mode without `runtime:world-operate`;
  - `target_scope_not_readable`: a target space where the requester has no membership whose ceiling
    holds the class;
  - `world_source_limit_reached`: the world already has 1,000 live sources. The route's insert
    already counts open and live requests under the same per-world lock (a 429 before any row is
    written), so this reason guards the policy step and is not reached in normal operation.

  The database refuses `policy_validated` whenever that function names a reason.
- **store** keeps the staged bytes in the artifact store, encrypted (`aes-256-gcm-v1`) like every
  non-public artifact. The artifact ID is `ingestion-source:<source sha256>:<digest>`, the digest's
  first 32 hex of the SHA-256 of the length-framed `clockgrove-ingestion-artifact-v3`, world,
  timeline, space and class: the bytes and their scope, nothing else. Every field the store keeps is
  a function of those: the class `durable`, and the media type `application/pdf` for bytes starting
  `%PDF-`, else `text/plain`. After `n` tombstones of that ID, the step stores generation
  `<artifact id>:<n+1>` instead, so re-ingesting deleted bytes stores a new artifact. Each request keeps its own declared media type and retention. The step
  first reads the artifact by its ID and, when it is stored and holds the same bytes, reuses it
  without a put, so a second request with the same bytes and scope records only a second request and
  writes no second bucket object. Only when it is not stored does the step put it. Leaving
  `policy_validated` clears the staged bytes.
- **publish** marks the source `available`.

Each step is retried 3 times with exponential backoff from 1 s. After that the request ends `failed`
with the step named. If the last attempt committed its transition but its reply was lost, nothing is
failed and the run carries on from the committed state. A failed request is retried by a new request
(a new `clientRequestKey`).

Every step re-reads the request's state before acting, and every transition writes only from its
expected state. A workflow killed between any two steps and restarted therefore reaches the same
final state, with no duplicate artifact or event. The Cloudflare `IngestionWorkflow` class
(`apps/runtime/src/cloudflare-adapters.ts`) is the only driver of these steps; its step attempts
retry under `step.do`.

A put can still leave a bucket object no artifact row references in two cases: an attempt killed
between the bucket write and the row's insert, and two store steps that find the same artifact
missing at once (the second put's sealed copy loses the insert). Each such object is one sealed copy
of a source, at most 20 MiB, under `durable/<tenant>/sha256/`; nothing removes it yet
(`db/retention.json`, `clockgrove.ingestion_requests`). A store step whose put committed but whose
`artifact_stored` transition failed on every attempt records `failed` with the artifact ID, so the
request still cites its stored copy.

A request's Workflow instance ID frames its tenant and request ID (`docs/runbooks/runtime.md`). The
route starts it; a repeat of a still-open request restarts an instance that errored, was terminated
or completed. A cron sweep (`clockgrove.open_ingestion_requests`, `reconcileOpenIngestion`) restarts
the instance of each request no step has moved for 15 minutes, 25 a run: an open request, or an
`available` or `failed` one whose end is due. So a request whose launch was lost, or whose run ended
with the database down, still reaches its state without another client request. Each pick stamps the request in `clockgrove.ingestion_reconcile_picks`, a narrow
table kept off the request row so the sweep never rewrites (and rehashes) a staged source, and the
page takes the least recently picked first, so requests a restart does not move rotate behind the
rest and never starve newer stalled requests. Asking for a page claims it.

### Ends

Every run ends with one **settle** step (retried 3 times like the others), for a request in
`available`, `failed`, `superseded`, `retired` or `deleted`. In one transaction it moves this
request, the requests citing its artifact and its refresh siblings to each end that
`clockgrove.ingestion_end_due` names, each with its receipt, decision and event, then tombstones each
artifact no live request cites. The guard refuses an end the function does not name:

- `deleted`: a deletion order names any request citing the same artifact. Requests of different
  principals in one scope share an artifact when their bytes match, whatever media type and retention
  each declared, so one order moves every `artifact_stored`, `available` or `failed` request citing
  it (the index `ingestion_requests_artifact`, 0102, finds them).
- `superseded`: the request declared `refresh: "supersede"` and a newer request of the same
  principal, world, timeline, space, target spaces, class and `clientRequestKey` is `available`.
- `retired`: the request declared `retention: "ephemeral"` and has been `available` for 30 days, the
  `ephemeral/` expiry that every environment's `retention.artifactDays` sets
  (`infra/environments/*.json`). A `durable` source is never retired.

Settling never writes `failed`. When its retries run out the instance errors and the sweep restarts
it.

An artifact is tombstoned (`clockgrove.artifact_tombstones`, through
`clockgrove.tombstone_ingestion_artifact`, by the world's system principal) once no `artifact_stored`
or `available` request cites it. The store then refuses every read of it with
`ArtifactTombstonedError`, and a put at its ID. The settle step erases the artifact's bucket object
after the tombstone commits, and again on every replay, so a crash between the two is repaired by the
run's retry or restart. `clockgrove.artifact_references` is unchanged and append-only (0012): the
row and its content hash stay. From 0103 the ingestion Workflow's store (`ingestionArtifactStore`,
inline limit 0) keeps every source as a bucket object; a source stored inline before 0103 keeps its
ciphertext in its row, unreadable through the store once tombstoned. Each ended request's history,
events and source hash stay.
