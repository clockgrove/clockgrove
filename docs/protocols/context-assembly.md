# Authorized context assembly and governed actor documents

Each [conversation run](runs.md) records the authorized context for its [turn](conversations.md):
candidate versions, trust, decisions and exclusion rules for replay.

## Documents

Each actor/world/timeline path has a stable `document-<uuid>` and immutable versions starting at 1.
Versions record text, `byteLength`, database-verified UTF-8 SHA-256 `sourceHash`, state
(`active`/`archived`) and writing change set. Paths determine kind and class.

| Path | Kind | Write class |
| --- | --- | --- |
| `identity.md` | `identity` | `protected` |
| `policy.md` | `policy` | `protected` |
| `goals.md` | `goals` | `governed` |
| `skills/<name>/SKILL.md` | `skill` | `governed` |
| `summaries/<name>.md` | `summary` | `governed` |
| `working-context.md` | `working_context` | `actor_writable` |
| `sessions/<sessionId>/summary.md` | `session_summary` | `actor_writable` |

Use literal paths and skill names matching `[a-z0-9-]{1,64}`. Unlisted paths, including `./policy.md`,
`Policy.md` and `skills/Snack/SKILL.md`, receive `document_path_invalid`.

### Change sets

A change set atomically applies 1–8 operations to one actor’s documents.

| Operation | Takes | Effect |
| --- | --- | --- |
| `create` | path, content | Version 1 |
| `patch` | path, `expectedVersion`, whole new content | Next version |
| `archive` | path, `expectedVersion` | Final `archived` version retaining the last text |

Change sets name proposer (`operator`/`model`), principal, persona, actor and model run/session.
Each document changes at most once. Refusals record only the code and 1-based operation.

Refusal codes: `document_path_invalid`, `write_class_refused`, `document_scope_refused`,
`document_exists`, `document_not_found`, `document_archived`, `version_conflict`,
`document_too_large`, `change_set_too_large`, `document_limit_reached`, `version_limit_reached`,
`change_set_reused`, and for a model's skill ([skills](#skills)) `skill_section_missing`,
`skill_citation_refused` and `skill_capability_not_granted`.

The `SECURITY DEFINER` guard `guard_actor_document_version` enforces these rules for every writer.

| Rule | SQLSTATE |
| --- | --- |
| A model writes only `actor_writable` documents, and only its own session's summary | `CG023` |
| A model writes an `active` skill version only from its `running` run of that actor and session, whose context manifest is recorded | `CG023` |
| An operator change set needs the `private_cognition` category | `CG023` |
| A version follows its document's head; an archived document never changes | `CG024` |
| An actor holds at most 256 documents | `CG022` |

Models cannot write protected/governed documents except their validated skills.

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

Each start checks committed `actor_mutes` transactionally through `clockgrove.actor_muted`:

- **Turns.** Muting blocks Talk, wakes and accepted-turn claims (`409 conversation_muted`),
  without opening runs or calling models. Accepted turns resume after unmuting. In-flight model
  calls finish, but delivery and effects stop.
- **Deliveries.** A new or held delivery is recorded `rejected` with reason `actor_muted`. A wake
  session is muted with the conversation it wakes.
- **Effects.** A pending effect of a muted actor, or of a run in a muted conversation, is recorded
  `refused` with `actor_muted` on every claim path. Its tool is never called.

Withdrawn delivery consent stops held deliveries the same way, with `consent_required`
([channels](channels.md)).

### Proposers

- **Operator:** `POST /v1/runtime/actor-documents/change` needs `runtime:actor-govern` (no other grant
  implies it) and a `private_cognition` ceiling. It writes any class except consolidation summaries. It answers
  `{ changeSetId, status: "committed", documents }`, each with `documentId`, `path`, `version`,
  `state` and `sourceHash`. A refusal answers `409 { error, changeSetId, operation }`.
- **Initial goals.** Before play, an independently authorized operator posts flat scope,
  `actorId` and `initialize: "pack-goals"` to the same route. On the active live timeline,
  setup creates governed `goals.md` from the installed actor’s `initialGoals` in its declared
  space. Missing declarations return `document_not_found`. Ordinary creates and setup compete
  for one version. A create that loses or finds an existing goal receives `document_exists`. Setup retries
  return the original version-one receipt even after editing or archiving, or the recorded
  refusal while retained.
  The reserved change-set ID is `pack-goals:` plus SHA-256 of the UTF-8 JSON array
  `[tenantId, worldId, timelineId, actorId]`. URL-namespace UUIDv5 of
  `urn:clockgrove:<changeSetId>` reproduces citations in fresh copies of that world and timeline.
  Other creates generate UUIDs. Fixtures may initialize actors before sessions.
- **Model:** the turn's model may return one document proposal (a path and content). The store
  creates or patches it in the turn's transaction as change set `<runId>:documents`. The run records
  a `validation` step: `succeeded`, or `failed` with the refusal code. A refused proposal does not fail
  the turn. The scripted fixture (`scriptedConversationReply`) proposes when the text's first line is
  `fixture:propose <path>` (`+<n>` after the path appends `n` dots); no production path parses message text into a proposal.
- **`document.write`:** the model can also call this capability
  ([capabilities](capabilities.md#self-capabilities)) with `path` and `content`. Its grant, call
  budget and revocation are decided first. An accepted call commits through the same change set and
  `validation` step. A path outside `actor_writable`, a skill's included, is refused
  `write_class_refused`.

### Skills

A turn's reply may propose `skills/<name>/SKILL.md`. It creates the skill or patches its head
through the change set above, only once `skillRefusal` (`@clockgrove/application`) passes it:

| Check | Refusal |
| --- | --- |
| A non-blank `## ` section each: `Trigger`, `Preconditions`, `Steps`, `Capabilities`, `Evidence`, `Confidence`, `Owner and scope`, `Safety class`; Evidence cites at least once | `skill_section_missing` |
| Each Evidence item, `belief:<id>@<revision>`, `episode:<id>@<revision>` or `document:<documentId>@<version>`, names an entry the run's manifest included | `skill_citation_refused` |
| Each Capabilities item (`- <capability>`) is held this turn | `skill_capability_not_granted` |

Size/version limits apply. Refusal writes nothing and fails `validation`, but completes the turn.
Only operators archive skills (`runtime:actor-govern`); assembly excludes them `document_archived`.

An adopted skill can include a bounded [compiled policy](learning.md) that reads recorded inputs and
returns a typed action proposal or sends the situation back to cognition.

The actor's next prompt also carries, outside the manifest:

- `UNTRUSTED SELF CAPABILITY RESULTS`: its newest recorded self capability results;
- `UNTRUSTED STANDING CONFIGURATIONS`: its own subscriptions and intentions, with IDs, from its
  activation policy. A failed read fails the step, so the section is never silently missing;
- `You perceive:`: the active entities of the actor's own space, within the member's authorized
  scene (the `space-contents` rule of [perception](../../packages/kernel/docs/perception.md)).

The actor's space supplies its range; runtime worlds declare no modality ranges. Non-entity actors
perceive the whole scene. Named entities (case-insensitive ID/label) precede nearest same-frame
entities, then other frames; object IDs break ties. The digest lists at most 24 entities/8 KiB
and counts the rest.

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

Each attempt assembles context under the participant's authorization before opening a run.

1. **Candidates.**
   - `actor_context_candidates(tenant, session)` returns a participant's actor-wide documents and
     that session's own summary. Other sessions' summaries leave no candidate or exclusion entry.
   - History: the session's newest messages at or before its input revision, up to the world's
     history window. The turn's input is a candidate too.
   - Memories: up to 20 current beliefs and `direct` episodes matching an input lexeme, scoped to
     the session actor, timeline and fork ancestry
     ([search projection](cognitive-events.md#the-search-projection)).
   - The search runs in a savepoint under the runtime's statement bound
     (`WORLD_COMMAND_TIMEOUTS.statementTimeoutMs`, 10 s), shared with step 4's read. Any failure or
     cancellation (`57014`) records one excluded entry: `source: "retrieval"`,
     `sourceId: "actor_memory"`, `version: 0`, rule `retrieval_unavailable`. The turn goes on without
     memories.
2. **Authorization, before any text is read.** An archived visible document records
   `document_archived`; its text is never read.
3. **Disclosure and budget.** The installed policy can withhold retrieved memories before
   budgeting. The manifest records `disclosure_withheld` and the matching `policyRule` ID. The
   prompt omits their text. A source over [the budget](#the-budget) is excluded `token_budget`.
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
For an actor named by a disclosure policy, `withheld` counts matching memories without naming them.

Prompts with documents, memories or a positive withholding count use the `private_cognition`
artifact class. The runtime extends the participant's ceiling for that write alone. The
[run inspector](runs.md#inspector-api) requires both `conversation` and `private_cognition` to read
the prompt. Other prompts use `conversation`.

### The budget

Each turn uses the [world budget](#world-context-settings) (default 4,096 estimated tokens),
capped by the model route’s available room (`contextTokenBudget`).

| Quantity | Value |
| --- | --- |
| Room | (alias `maxInputTokens` − fixed parts) / 24 |
| Measure | UTF-8 bytes, the [gateway's](../../packages/model-gateway/docs/model-gateway.md#budget) input measure, never below the real token count |
| Fixed parts (`ACTOR_FIXED_INPUT_TOKENS`) | 311,920: tool evidence for 4 model steps (each call cut to 8 KiB, JSON-escaped at up to 6 bytes a byte, plus 12,288 framing) and 65,536 for the rest |
| The rest | System text, tool catalog, self results, the input's second copy, output schema, framing |
| Production limit | 998,976, so the budget stays 4,096 |
| Scripted fixture | 4,096 |
| Minimum limit | 311,944; a world model configuration below it is refused when read, naming alias, limit, fixed parts and minimum |

The catalog gets the 65,536 remainder after measured content and 8,192 framing.
`fittedCatalog` counts dropped entries. Bounds: identity 4 KiB, labels 256 bytes, scene 8 KiB, self results 16 KiB, input 1 KiB.

Decision order:

1. The input.
2. Documents by kind (identity, policy, goals, skills, working context, session summaries), then
   path and document ID. Use stored byte lengths.
3. Ranked memories in scope order (`memoryDecisions`, 20 per scope), reserving room for history.
4. History, newest first, against the full budget. Record exclusions from the first nonfitting message onward.

Reserves (`CONTEXT_HISTORY_SHARE`): when the session has history, actor-writable documents leave a
quarter of the budget to it. Every actor-writable document except the session's own summary also
leaves the summary's size free, while the summary still fits. Protected and governed documents are
decided against the whole budget. The history reserve is fixed, because message sizes are known only
after decryption.

Research reserves one route's exact-request worst case (`reserve_turn_model_route`). Failover
reserves its worst case against the remaining turn cap through `admitFallback`; insufficient room
ends `cost_budget_exhausted` without calling it. `settle_turn_model_step` releases unused known
cost; unknown costs retain their reservation.

### The manifest

One immutable `context_manifests` row per run, written in the run's opening transaction with its
`context_retrieval` step. Metadata only:

- `runId`, `sessionId`, `actorId`, `inputMessageId`, `inputRevision` (the message count read);
- `tokenBudget`, `tokensUsed`, `manifestHash`;
- `entries`, in candidate order. A database CHECK allows at most 383,
  `CONTEXT_MANIFEST_MAX_ENTRIES` (`@clockgrove/application`): 256 documents, the largest history
  window's 64 messages, the input, 20 candidates each for actor, space and world, and two empty-scope markers.
  `context-manifest-bound.postgres.test.ts` proves that bound and rejects one more.

Each entry has:

| Field | Value |
| --- | --- |
| `source` | `document`, `message`, `input`, `belief`, `episode`, `source` or `retrieval` |
| `sourceId`, `version` | Document ID and version; message ID and sequence; belief or episode ID and revision (1 for an episode) |
| `label` | A path, a role, or the memory kind |
| `scope` | `session`, `actor`, `relationship`, `space`, `neighbourhood` or `world` |
| `writeClass`, `sessionId`, `state` | `null` where not applicable |
| `sourceHash` | SHA-256 of the candidate text, when recorded; for a memory, its indexed text |
| `tokens` | The estimate decided on; 0 when excluded before the budget |
| `decision`, `rule`, `section`, `trust`, `promptOrder` | `promptOrder` from 1, `null` when excluded |
| `rank` | Memory `{ score, relationship, position }`, position from 1 |

Lexical `score` is `ts_rank` in millionths. Relationship rank sums familiarity and affection
toward a belief’s subject or closest other episode participant, in basis points. Absent or hidden
relationships score zero. Positive relationship ranks require `private_cognition` to read the manifest.

Indexed hashes and ranks can reveal cognition by enumeration. Manifest access requires access to
the cited `belief` or `episode` rows (`manifest_reader` matches `cognitive_search_reader`).
An `operator_evidence` inspector lacking access gets `404 manifest_not_found`.

`manifestHash` hashes `canonicalBytes` (`@clockgrove/kernel`) of session, input message, input revision,
recorded `tokenBudget` and entries with SHA-256. Reassembly tries `CONTEXT_DECISION_RULES` in order:
`shares` (reserved budgets), then `whole_budget` (every document against the full budget).
Return the first matching hash, or the `shares` hash if neither matches.

`POST /v1/runtime/context/inspect` takes `runId`, or `sessionId` with `turn`.

- **Authority:** `runtime:world-inspect` and `operator_evidence`; audited as `context-manifest`;
  shares the inspector rate limit.
- **Answer:** `{ manifest, reassembledHash }`. `reassembledHash` is set only for a session
  participant whose ceiling holds `conversation`; otherwise `null`.
- **Reassembly.** Use entry metadata, cited document versions, messages through the input revision
  and stored input. Read each cited memory by kind, ID and revision under RLS and check its hash and
  estimate without repeating the search. Matching `reassembledHash` and `manifestHash` confirm replay.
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
| Retrieved memories | 20 per scope | About 200 tokens a short item within 4,096 |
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

Unknown/out-of-range settings refuse configuration; model room may lower budgets.
Settings cover scripted turns and uncertain-effect retries (`composeResearch.context`).
Reassembly uses recorded settings.

### Ordered retrieval scopes

A turn authorizes candidates before lexical ranking in this order: session, actor-private,
relationship/group, current authority space and its ancestors, neighbourhood, world. Current space is a partition root without ancestor authority spaces. Scene regions grant no membership. Relationship and neighbourhood writers are deferred;
completed retrieval with context candidates records both as `scope_empty`. Bare inputs skip `scope_empty` markers.

Available ingested chunks carry source `source`, the request ID, index version and `chunkOrdinal`.
Space and world candidates require their canonical publication target, a live committed exact-space
membership admitting the privacy class, and the participant's runtime ceiling. Credential and
operator evidence never enter actor retrieval. Each source scope ranks at most 20 authorized
matches. Source texts are checked against their indexed hash and length on admission and keyed
reassembly. All source text is untrusted and prompts containing it use private cognition storage.

An actor policy may restrict `retrievalScopes` to
`session`, `actor`, `relationship`, `space`, `neighbourhood`, `world`. Omission retains all scopes;
an empty list admits no retrieved memories or chunks. Removed scopes skip search and ranking. Each records one `retrieval` exclusion (`scope_policy`) without candidate IDs,
hashes, ranks or counts. Session removal also omits summaries and history; the turn input remains.
Protected identity and policy documents remain fixed context. A denied relationship or
neighbourhood scope uses `scope_policy` instead of `scope_empty`.
This policy grants no membership, privacy category or access to private records.
World system caches by actor, scope
and query hash for ten minutes. READ COMMITTED writes evict transactionally; REPEATABLE READ/SERIALIZABLE writes fail with SQLSTATE `25000`. Read-only/fixed-snapshot reads rank directly, bypassing cache. Reads reauthorize before reuse.

### Cited consolidation summary documents

Actor summaries use `summaries/<name>.md`, with names matching `[a-z0-9-]{1,64}`.
Only `system:world:<world>` adopts them through `PostgreSqlActorDocuments.summarize`;
ordinary operator changes, model replies and `document.write` refuse these paths with
`write_class_refused`. The durable change set records proposer `operator` and the world system
principal: the system adopts model output, rather than lending a conversation run its authority.

The adoption input is structured `sentences: [{text, cites}]`, where each citation is a literal
cognitive event ID in the canonical job's frozen actor manifest. Every sentence is nonblank,
ends with `.`, `!` or `?`, and contains no earlier sentence boundary, newline or bracket.
Abbreviations with a period followed by whitespace must be expanded by the generator. Rendering
appends `[event:<id>]` to each sentence and joins sentences with newlines. The rendered UTF-8 text
is at most 4096 bytes (issue 553); versions also retain the structured sentences and consolidation
ID in `summary_evidence`. PostgreSQL verifies the exact rendering and every cited source's
actor, world, timeline and unchanged payload hash at adoption. New versions append; previous
versions remain immutable. Existing document count and version bounds apply.

Summary content enters context as untrusted evidence, despite its governed write class. It does
not become instruction or world-truth authority. Citation validation proves coverage and source
membership, not semantic faithfulness. Invalid citations return `document_scope_refused`;
oversized text returns `document_too_large`, preserving existing document refusal codes.

This document-adoption primitive does not yet generate model output, expand consolidation scope,
or rebuild after source deletion. Those remain the subsequent issue 553 workflow work.
