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
- `retention` is `durable` or `ephemeral` (the artifact store's retention class); `refresh` is `none`
  or `supersede`.
- `clientRequestKey` is 1 to 128 characters of `[A-Za-z0-9._:-]`.

Media types are `text/plain`, `text/markdown` (valid UTF-8) and `application/pdf` (starting with
`%PDF-`). A source is at most 20 MiB (20,971,520 decoded bytes). The route reads at most the base64
of 20 MiB plus 64 KiB of body (`INGESTION_MAX_REQUEST_BYTES`): a longer body, by its Content-Length
or as it streams, is answered 413 before it is parsed or the grant is checked.

The route needs `ARTIFACT_KEYRING` and `ARTIFACTS_BUCKET` (a sealed source over the store's 128 KiB
inline limit is kept in the bucket); without either it answers 503 `inspector_unavailable`.

Answers:

| Status | Body | When |
| --- | --- | --- |
| 202 | `{ "requestId", "state" }` | Recorded, or an exact repeat of a recorded request |
| 400 | `invalid_ingestion_request` | Malformed body, or class `credential` or `public_scene` |
| 403 | `authorization_refused` | No live `runtime:world-ingest` membership in the request's tenant, world, timeline and space (another tenant or world, an unknown space, or a grant withdrawn) |
| 409 | `ingestion_request_conflict` | Same request ID, different body |
| 413 | `source_too_large` | Over 20 MiB, or a body over `INGESTION_MAX_REQUEST_BYTES` |
| 503 | `inspector_unavailable` | No `ARTIFACT_KEYRING` or `ARTIFACTS_BUCKET`, or PostgreSQL down |
| 415 | `unsupported_media_type` | Any other media type, or bytes that are not the declared type |

A refused request writes nothing.

The request ID is `ingestion:` and the SHA-256 of the length-framed principal, world, source
SHA-256, timeline, space, sorted target spaces and client request key. A retry with the same body
answers the same request.

A class outside the requester's ceiling is still recorded at that class: the request's transaction
adds only that class to the session's ceiling, for its own write and the read of its own row, and its
authority decision records the requester's real ceiling. The requester supplied the bytes, so nothing
it could not read is shown to it, and the policy step rejects the request, clearing the bytes.

## Lifecycle

```text
requested → policy_validated → artifact_stored → available
requested → rejected
requested | policy_validated | artifact_stored → failed
available → superseded | retired | deleted
```

The requester writes `requested`. The `IngestionWorkflow`, as the world's system principal
`system:world:<world>`, writes every later transition. Each transition is one row in
`clockgrove.ingestion_events`, naming its principal, and is written in the same transaction as an
attributed command receipt (`trusted:ingestion:<request>:<state>`) and its allowing authority
decision. This is the binding of migration 0094; no world event, schedule or dispatch is written.

- **policy** decides `policy_validated` or `rejected` with a reason. PostgreSQL decides from the
  requester's live, committed membership (`clockgrove.ingestion_policy_refusal`, 0098):
  - `ingest_grant_not_held`: the requester no longer holds `runtime:world-ingest` in the request's
    scope (withdrawn, revoked or not yet committed), or now holds it only as an actor;
  - `privacy_class_not_granted`: the class is not in the requester's membership ceiling;
  - `authority_mode_not_granted`: an operator mode without `runtime:world-operate`;
  - `target_scope_not_readable`: a target space where the requester has no membership whose ceiling
    holds the class;
  - `world_source_limit_reached`: the world already has 1,000 live sources.

  The database refuses `policy_validated` whenever that function names a reason.
- **store** puts the staged bytes in the artifact store, encrypted (`aes-256-gcm-v1`) like every
  non-public artifact. The artifact ID is `ingestion-source:<source sha256>:<digest>`, the digest's
  first 32 hex of the SHA-256 of the length-framed `clockgrove-ingestion-artifact-v2`, world,
  timeline, space, class, media type and retention. A second request with the same bytes and scope
  (and the same media type and retention, which an artifact never changes) reuses the artifact and
  records only a second request; the same bytes as another media type or retention are their own
  artifact. Leaving `policy_validated` clears the staged bytes.
- **publish** marks the source `available`.

Each step is retried 3 times with exponential backoff from 1 s. After that the request ends `failed`
with the step named. If the last attempt committed its transition but its reply was lost, nothing is
failed and the run carries on from the committed state. A failed request is retried by a new request
(a new `clientRequestKey`).

Every step re-reads the request's state before acting, and every transition writes only from its
expected state. A workflow killed between any two steps and restarted therefore reaches the same
final state, with no duplicate artifact or event.

A request's Workflow instance ID frames its tenant and request ID (`docs/runbooks/runtime.md`). The
route starts it; a repeat of a still-open request restarts an instance that errored, was terminated
or completed. A cron sweep (`clockgrove.open_ingestion_requests`, `reconcileOpenIngestion`) restarts
the instance of each request no step has moved for 15 minutes, 25 a run, so a request whose launch
was lost, or whose run ended with the database down, still reaches a terminal state without another
client request. Each pick stamps the request in `clockgrove.ingestion_reconcile_picks`, a narrow
table kept off the request row so the sweep never rewrites (and rehashes) a staged source, and the
page takes the least recently picked first, so requests a restart does not move rotate behind the
rest and never starve newer stalled requests. Asking for a page claims it.

Deleting a source, and supersession and retirement, come in the Objective's second part. Requests of
different principals in one scope share an artifact when their bytes, media type and retention
match. Deleting a source therefore tombstones its artifact, making its bytes unreadable, and moves
every live request citing that artifact to `deleted` in the same transaction; each request's history
and source hash stay. The index `ingestion_requests_artifact` (0098) finds those requests.
