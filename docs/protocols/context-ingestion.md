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
- `privacyClass` is any privacy class but `credential`.
- `authorityMode` is `unverified-artifact`, `participant-testimony`, `actor-directed-message`,
  `creator-reference` or `trusted-external-observation`. The last two need the requester's explicit
  `runtime:world-operate` grant (an operator's), never a participant's.
- `retention` is `durable` or `ephemeral` (the artifact store's retention class); `refresh` is `none`
  or `supersede`.
- `clientRequestKey` is 1 to 128 characters of `[A-Za-z0-9._:-]`.

Media types are `text/plain`, `text/markdown` (valid UTF-8) and `application/pdf` (starting with
`%PDF-`). A source is at most 20 MiB (20,971,520 decoded bytes).

Answers:

| Status | Body | When |
| --- | --- | --- |
| 202 | `{ "requestId", "state" }` | Recorded, or an exact repeat of a recorded request |
| 400 | `invalid_ingestion_request` | Malformed body |
| 403 | `authorization_refused` | No live `runtime:world-ingest` membership in the scope |
| 409 | `ingestion_request_conflict` | Same request ID, different body |
| 413 | `source_too_large` | Over 20 MiB |
| 415 | `unsupported_media_type` | Any other media type, or bytes that are not the declared type |

A refused request writes nothing.

The request ID is `ingestion:` and the SHA-256 of the length-framed principal, world, source
SHA-256, timeline, space, sorted target spaces and client request key. A retry with the same body
answers the same request.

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
  requester's live membership (`clockgrove.ingestion_policy_refusal`, 0098):
  - `privacy_class_not_granted`: the class is not in the requester's ceiling;
  - `authority_mode_not_granted`: an operator mode without `runtime:world-operate`;
  - `target_scope_not_readable`: a target space where the requester has no membership whose ceiling
    holds the class;
  - `world_source_limit_reached`: the world already has 1,000 live sources.

  The database refuses `policy_validated` whenever that function names a reason.
- **store** puts the staged bytes in the artifact store, encrypted for every class but
  `public_scene` as for any artifact. The artifact ID is `ingestion-source:<source sha256>:<scope digest>`,
  so a second request with the same bytes and scope reuses the artifact and records only a second
  request. Leaving `policy_validated` clears the staged bytes.
- **publish** marks the source `available`.

Each step is retried 3 times with exponential backoff from 1 s. After that the request ends `failed`
with the step named. A failed request is retried by a new request (a new `clientRequestKey`).

Every step re-reads the request's state before acting, and every transition writes only from its
expected state. A workflow killed between any two steps and restarted therefore reaches the same
final state, with no duplicate artifact or event.

Deleting a source, and supersession and retirement, come in the Objective's second part.
