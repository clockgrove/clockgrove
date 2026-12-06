# Authorized context assembly and governed actor documents

An actor has governed, versioned Markdown documents. Each model turn assembles its context
authorization-first and records a context manifest. The manifest lists every candidate source with
its version, trust label and decision, and the rule behind each exclusion. It can be reproduced from
its recorded inputs. Turns are conversation turns ([private conversations](conversations.md)); their
runs are [run and step evidence](runs.md).

## Documents

A document belongs to one actor of one world timeline. It has a stable ID (`document-<uuid>`) for its
path and immutable versions numbered from 1. Each version records its text, `byteLength`,
`sourceHash` (SHA-256 hex of the UTF-8 text, checked by a database CHECK), state (`active` or
`archived`) and the change set that wrote it. The path fixes the kind, and the kind fixes the write
class:

| Path | Kind | Write class |
| --- | --- | --- |
| `identity.md` | `identity` | `protected` |
| `policy.md` | `policy` | `protected` |
| `goals.md` | `goals` | `governed` |
| `skills/<name>/SKILL.md` | `skill` | `governed` |
| `working-context.md` | `working_context` | `actor_writable` |
| `sessions/<sessionId>/summary.md` | `session_summary` | `actor_writable` |

A skill's `<name>` matches `[a-z0-9-]{1,64}`. Paths are not normalised. `./policy.md`, `Policy.md`,
`skills/Snack/SKILL.md` and any other path are refused `document_path_invalid`.

### Change sets

Every write is a change set of 1 to 8 operations over one actor's documents, all or nothing:

| Operation | Takes | Effect |
| --- | --- | --- |
| `create` | path, content | Version 1 |
| `patch` | path, `expectedVersion`, whole new content | Next version |
| `archive` | path, `expectedVersion` | A final version with the last text and state `archived`; it never changes again |

A change set names its proposer (`operator` or `model`), principal, persona, actor and, for a model,
its run and session. Each document changes at most once per change set. A refused change set writes
only its refusal row, naming the code and the operation (from 1) that caused it.

Refusal codes: `document_path_invalid`, `write_class_refused`, `document_scope_refused`,
`document_exists`, `document_not_found`, `document_archived`, `version_conflict`,
`document_too_large`, `change_set_too_large`, `document_limit_reached`, `version_limit_reached`,
`change_set_reused`, and for a model's skill ([skills](#skills)) `skill_section_missing`,
`skill_citation_refused` and `skill_capability_not_granted`.

The database guard `guard_actor_document_version` (`SECURITY DEFINER`) applies the rules to every
writer:

| Rule | SQLSTATE |
| --- | --- |
| A model writes only `actor_writable` documents, and only its own session's summary | `CG023` |
| A model writes an `active` skill version only from its `running` run of that actor and session, whose context manifest is recorded | `CG023` |
| An operator change set needs the `private_cognition` category | `CG023` |
| A version follows its document's head; an archived document never changes | `CG024` |
| An actor holds at most 256 documents | `CG022` |

So a path a model returns can never reach a protected or governed document, except a skill its own
turn validated. A participant may insert an `actor_writable` or `skill` document row (RLS
`document_writer`); its versions are held by the guard above.

### Operator mute

`POST /v1/runtime/actor-mute` takes version 1, the flat authorized scope, `actorId`, `sessionId` (a
conversation of that actor, or `null` for the whole actor) and `muted`.

- **Authority:** `runtime:actor-govern` and a `private_cognition` ceiling, else
  `403 authorization_refused`.
- **Answer:** `{ actorId, sessionId, muted, version, changedBy, changedAt }`; `version` counts every
  change. Unmuting what was never muted answers `muted: false`, `version: 0`.
- **Not found:** an actor with no conversation session in the timeline, or a session not the
  actor's, answers `404 conversation_not_found`.
- **Limits:** not held to the inspector rate limit. Each change is appended to `actor_mute_changes`
  in its transaction. That log allows 300 changes per principal per hour (`429
  inspection_rate_limited` beyond) and keeps 90 days. A refused request is audited in
  `inspector_accesses` as `actor-mute`.

A mute takes effect when it commits (`actor_mutes`). Each start reads it in its own transaction
through `clockgrove.actor_muted`:

- **Turns.** A muted actor or conversation accepts no Talk or wake and claims no accepted turn. Talk
  answers `409 conversation_muted`; a wake settles with that outcome. No run opens and no model is
  called. An accepted turn resumes once unmuted. A turn already inside its model call finishes, but
  its delivery and effects are stopped.
- **Deliveries.** A new or held delivery is recorded `rejected` with reason `actor_muted`. A wake
  session is muted with the conversation it wakes.
- **Effects.** A pending effect of a muted actor, or of a run in a muted conversation, is recorded
  `refused` with `actor_muted` on every claim path. Its tool is never called.

Withdrawn delivery consent stops held deliveries the same way, with `consent_required`
([channels](channels.md)).

### Proposers

- **Operator:** `POST /v1/runtime/actor-documents/change` needs `runtime:actor-govern` (no other grant
  implies it) and a `private_cognition` ceiling. It writes any class. It answers
  `{ changeSetId, status: "committed", documents }`, each with `documentId`, `path`, `version`,
  `state` and `sourceHash`. A refusal answers `409 { error, changeSetId, operation }`.
- **Model:** the turn's model may return one document proposal (a path and content). The store
  creates or patches it in the turn's transaction as change set `<runId>:documents`. The run records
  a `validation` step: `succeeded`, or `failed` with the refusal code. A refused proposal does not fail
  the turn. The scripted fixture (`scriptedConversationReply`) proposes when the text's first line is
  `fixture:propose <path>` (`fixture:propose <path> +<n>` appends `n` dots, so a proposal can
  outgrow the 1 KiB message); no production path parses message text into a proposal.
- **`document.write`:** the model can also call this capability
  ([capabilities](capabilities.md#self-capabilities)) with `path` and `content`. Its grant, call
  budget and revocation are decided first. An accepted call commits through the same change set and
  `validation` step. A path outside `actor_writable`, a skill's included, is refused
  `write_class_refused`.

### Skills

A turn's reply may propose a skill, `skills/<name>/SKILL.md` (issue 500). It creates the skill, or
patches its head (version 2 and on), through the model's change set `<runId>:documents` above, and
only once a deterministic validation (`skillRefusal`, `@clockgrove/application`) passes it in the
commit transaction. Its read names the change set, proposer `model`, the run and the source hash.

| Check | Refusal |
| --- | --- |
| Each section is a `## ` heading line with a non-blank body: `Trigger`, `Preconditions`, `Steps`, `Capabilities`, `Evidence`, `Confidence`, `Owner and scope`, `Safety class`; Evidence holds a citation | `skill_section_missing` |
| Each Evidence list item is `belief:<id>@<revision>`, `episode:<id>@<revision>` or `document:<documentId>@<version>`, naming an entry the run's own manifest included | `skill_citation_refused` |
| Each Capabilities list item (`- <capability>`) is one the actor holds this turn, granted and not revoked | `skill_capability_not_granted` |
| At most 8,192 bytes | `document_too_large` |
| At most 1,000 versions | `version_limit_reached` |

Size is checked before the sections. A refusal is a refused change set and a failed `validation`
step; the turn still completes and no version is written. An operator's change set writes a skill
without this validation, as it writes any class. A model never archives a skill: the operator does,
per skill, with the `archive` operation under `runtime:actor-govern`. Context assembly then excludes
it `document_archived`, and every version stays readable. Skills count toward the 256 documents of
an actor.

The actor's next prompt also carries, outside the manifest:

- `UNTRUSTED SELF CAPABILITY RESULTS`: its newest recorded self capability results;
- `UNTRUSTED STANDING CONFIGURATIONS`: its own subscriptions and intentions, with IDs, from its
  activation policy. A failed read fails the step, so the section is never silently missing;
- `You perceive:`: the active entities of the actor's own space, within the member's authorized
  scene (the `space-contents` rule of [perception](../../packages/kernel/docs/perception.md)).

The perceive digest ignores the resolver's modality-range rule, because a runtime world declares no
ranges; the actor's space is its range. An actor that is not an entity perceives the whole scene.
Entities the message names (by object ID or label, case-insensitive) come first. Then come the
nearest in the actor's frame, then those in other frames, ties by object ID. At most 24 entities and
8 KiB are listed; a final line counts the rest.

### Reading a document

`POST /v1/runtime/actor-documents/read` takes `actorId`, `path` and an optional
`documentVersion`, any stored version (default the head). The envelope's own `version` must be 1.

- **Answer:** the version's text, its provenance (`changeSetId`, `proposer`, `principalId`, `runId`)
  and `retention`: `{ policy: "world_lifetime", maxVersions: 1000, maxDocumentBytes: 8192,
  maxDocuments: 256 }`.
- **Authority:** `runtime:world-inspect` and a `private_cognition` ceiling.
- **Errors:** an unknown path or version answers `404 document_not_found`.

### Who reads documents

A reader whose ceiling holds `private_cognition` reads every document of the tenant. A participant of
a session that addresses the actor reads that actor's documents, but never another session's summary
(RLS). Document text never enters scene state, the journal or any projection.

## Context assembly

Each turn attempt assembles its context before its run opens, under the participant's own
authorization.

1. **Candidates.**
   - `actor_context_candidates(tenant, session)` returns metadata of every document of the session's
     actor, only to a participant. Another session's summary is redacted (`foreign_session`): path
     `sessions/*/summary.md`, and `null` session, hash and length.
   - History: the session's newest messages at or before its input revision, up to the world's
     history window. The turn's input is a candidate too.
   - Memories: the session actor's current belief revisions and `direct` episodes that match any
     lexeme of the input, on its timeline and fork ancestry (`actor_memory_candidates`,
     [cognitive events](cognitive-events.md#the-search-projection)). At most 20, in search
     order, metadata only (kind, ID, revision, hash, byte length, rank). Another actor's or world's
     cognition is never returned or ranked.
   - The search runs in a savepoint under the runtime's statement bound
     (`WORLD_COMMAND_TIMEOUTS.statementTimeoutMs`, 10 s), shared with step 4's read. Any failure or
     cancellation (`57014`) records one excluded entry: `source: "retrieval"`,
     `sourceId: "actor_memory"`, `version: 0`, rule `retrieval_unavailable`. The turn goes on without
     memories.
2. **Authorization, before any text is read.** Another session's summary is excluded
   `other_session_private`; an archived document `document_archived`. Their text is never read.
3. **Budget.** See [the budget](#the-budget). A source that does not fit is excluded `token_budget`,
   and its text is never read.
4. **Read.** Only admitted text is read: documents in one query under RLS, memories in one keyed read
   in step 1's savepoint, messages decrypted from the session's artifacts. A document whose text does
   not match its candidate hash and length fails the assembly.
5. **Prompt.** Included sources go into three sections:
   - `protected`: `protected` documents;
   - `governed`: `governed` documents;
   - `untrusted`: `actor_writable` documents, memories in rank order, history oldest first, then the
     input. Each part is labelled `trust: "untrusted"`. A memory's part is
     `{ trust: "untrusted", source: "belief" | "episode", version, text }`.

   Protected policy never enters an untrusted section. Grants and the tool catalog are not manifest
   sources.

The prompt is `{ model, sessionId, caretakerMessages, promptVersion: "context-prompt-v1",
manifestHash, protected, governed, untrusted }`. Each part is `{ source, version, text }`.

A prompt that includes a document or memory is stored as a `private_cognition` artifact; otherwise
as `conversation`. The runtime adds `private_cognition` to the participant's ceiling for that one
write. Reading it through the [run inspector](runs.md#inspector-api) needs a participant whose own
ceiling holds `conversation` and `private_cognition`. A conversation-only participant reads only the
manifest.

### The budget

The turn's budget is the world's budget (4,096 estimated tokens by default,
[world settings](#world-context-settings)), lowered when the model route leaves less room
(`contextTokenBudget`):

| Quantity | Value |
| --- | --- |
| Room | (alias `maxInputTokens` − fixed parts) / 24 |
| Measure | UTF-8 bytes, the [gateway's](../../packages/model-gateway/docs/model-gateway.md#budget) input measure, never below the real token count |
| Fixed parts (`ACTOR_FIXED_INPUT_TOKENS`) | 311,920: tool evidence for 4 model steps (each call cut to 8 KiB, JSON-escaped at up to 6 bytes a byte, plus 12,288 framing) and 65,536 for the rest |
| The rest | System text, tool catalog, self results, the input's second copy, output schema, framing |
| Production limit | 998,976, so the budget stays 4,096 |
| Scripted fixture | 4,096 |
| Minimum limit | 311,944; a world model configuration below it is refused when read, naming alias, limit, fixed parts and minimum |

The tool catalog gets what is left of 65,536 after the rest, less 8,192 for prompt framing. Entries
that do not fit are dropped and counted in a closing note (`fittedCatalog`). Other parts are bounded
where made: identity 4 KiB, scene label 256 bytes, scene digest 8 KiB, self results 16 KiB, input
1 KiB.

Decision order:

1. The input.
2. Documents in kind order (identity, policy, goals, skills, working context, session summaries;
   then path and document ID), from their stored byte length.
3. Memories in rank order (`memoryDecisions`, at most `RETRIEVAL_CANDIDATE_LIMIT`), against the
   budget less the history reserve.
4. History newest first, against the whole budget. After one message is excluded, all older ones
   are too.

Reserves (`CONTEXT_HISTORY_SHARE`): when the session has history, actor-writable documents leave a
quarter of the budget to it. Every actor-writable document except the session's own summary also
leaves the summary's size free, while the summary still fits. Protected and governed documents are
decided against the whole budget. The history reserve is fixed, because message sizes are known only
after decryption.

Each research step reserves one model route at a time. Before sending, it reserves its primary
route's worst case for the exact request. On failover, the fallback's worst case is reserved against
what is left of the turn's cost cap (`reserve_turn_model_route`, through the gateway's
`admitFallback`). A fallback that does not fit is never called, and the step ends
`cost_budget_exhausted`. Once a step's cost is known, the rest of its reservation is released
(`settle_turn_model_step`). A step of unknown cost keeps all of it.

### The manifest

One immutable `context_manifests` row per run, written in the run's opening transaction with its
`context_retrieval` step. Metadata only:

- `runId`, `sessionId`, `actorId`, `inputMessageId`, `inputRevision` (the message count read);
- `tokenBudget`, `tokensUsed`, `manifestHash`;
- `entries`, in candidate order. A database CHECK allows at most 341,
  `CONTEXT_MANIFEST_MAX_ENTRIES` (`@clockgrove/application`): 256 documents, the largest history
  window's 64 messages, the input and 20 memories, or the unavailable marker in their place.
  `context-manifest-bound.postgres.test.ts` records a manifest of that size and has one more
  refused, so the two cannot drift apart.

Each entry has:

| Field | Value |
| --- | --- |
| `source` | `document`, `message`, `input`, `belief`, `episode` or `retrieval` |
| `sourceId`, `version` | Document ID and version; message ID and sequence; belief or episode ID and revision (1 for an episode) |
| `label` | A path, a role, or the memory kind |
| `scope` | `actor` or `session` |
| `writeClass`, `sessionId`, `state` | `null` where not applicable |
| `sourceHash` | `null` for another session's summary; for a memory, the SHA-256 hex of its indexed text |
| `tokens` | The estimate decided on; 0 when excluded before the budget |
| `decision`, `rule`, `section`, `trust`, `promptOrder` | `promptOrder` from 1, `null` when excluded |
| `rank` | Memories only: `{ score, position }`, `ts_rank` in millionths and search position from 1 |

A memory's indexed text comes from a small grammar, so its hash and rank could confirm cognition by
enumeration. A manifest with a `belief` or `episode` entry is therefore read only by the readers of
the rows it cites (`manifest_reader`, matching `cognitive_search_reader`). An `operator_evidence`
inspector without them gets `404 manifest_not_found`.

`manifestHash` is the SHA-256 of `canonicalBytes` (`@clockgrove/kernel`) over the session, input
message, input revision, recorded `tokenBudget` and entries. A reassembly tries each rule of
`CONTEXT_DECISION_RULES` in order (`shares`, the reserves above; then `whole_budget`, every document
against the whole budget). It answers the first hash equal to `manifestHash`, else the `shares` hash.

`POST /v1/runtime/context/inspect` takes `runId`, or `sessionId` with `turn`.

- **Authority:** `runtime:world-inspect` and `operator_evidence`; audited as `context-manifest`;
  shares the inspector rate limit.
- **Answer:** `{ manifest, reassembledHash }`. `reassembledHash` is set only for a session
  participant whose ceiling holds `conversation`; otherwise `null`.
- **Reassembly:** uses the entries' metadata, the cited document versions, the messages up to the
  input revision and the stored input. Memories are not searched again: each cited row is read by
  kind, ID and revision under RLS and checked against its hash and estimate. A reproduced context
  has `reassembledHash` equal to `manifestHash`.
- **Errors:** `404 manifest_not_found`. The document and context routes need `ARTIFACT_KEYRING`,
  else `503 inspector_unavailable`.

## Decided limits and retention

| Limit | Value | Reason |
| --- | --- | --- |
| Version size | 8,192 bytes (`document_too_large`) | Two versions fit one turn's budget with room for history |
| Operations per change set | 8 (`change_set_too_large`) | One actor's working set in one atomic step |
| Documents per actor | 256 (`document_limit_reached`) | Bounds candidate metadata read every turn |
| Versions per document | 1,000 (`version_limit_reached`) | A document that changes every turn for two sessions' lives |
| Context budget | 4,096 estimated tokens, or less if the route leaves less room | Never a prompt the gateway refuses |
| Token estimate | ceil(UTF-8 bytes / 4) | No tokenizer is bound |
| History window | 16 messages | Bounds messages decrypted per turn |
| Retrieved memories | 20 a turn | About 200 tokens a short item within 4,096 |
| History reserve | A quarter of the budget | 1,024 tokens by default: four 1,024-byte chat lines. The other 3,072 still admit a full-size version beside the largest input and a 768-token summary. |

Versions are kept for the world's life, because manifests cite exact versions. Refused change sets
are kept 90 days. Manifests follow their run. See `db/retention.json`.

### World context settings

A world sets these in the `context` object of its
[model configuration](world-presentation.md#runtime-inputs) (`WORLD_MODEL_CONFIG`), both optional:

| Field | Range | Default | Bound's reason |
| --- | --- | --- | --- |
| `tokenBudget` | 256 to 65,536 estimated tokens | 4,096 | 256 fits the 1 KiB input; 65,536 bounds document text read per turn |
| `historyWindow` | 1 to 64 messages | 16 | Bounds messages decrypted per turn |

A value out of range, or any other field, refuses the whole configuration when read. A model route
with less room still lowers the budget. The settings apply on the scripted path and to an operator's
retry of an uncertain effect (`composeResearch`'s `context`). A manifest records its turn's budget
and window, so reassembly never uses current settings.
