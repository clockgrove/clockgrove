# Private conversations

Private Talk sessions keep ordered PostgreSQL history across client restarts and owner eviction.
Talk is attributed to the person's world persona and stays private to the addressed actor.
Public Say is a separate command.

[conversations.openapi.json](conversations.openapi.json) defines the HTTP routes tested by
`apps/runtime/test/conversations.journey.postgres.test.ts`.
The [developer CLI](../runbooks/runtime.md#developer-conversation-cli) uses those routes on the
`cli` [channel](channels.md).

## Authority

Every route is `POST`, version 1, with the scope (tenant, world, timeline, space) in the body and a
member's bearer credential.

| Routes | Need |
| --- | --- |
| Session routes, Talk | `runtime:world-observe`, the `conversation` privacy category, a world persona |
| Say | `runtime:world-observe`, a world persona |

A new session, Say and an activation address only an entity projected in the request's space that
declares a Conversation mode (`clockgrove.conversation-mode`). Without it the answer is
`409 talk_unavailable`; an unknown or unprojected ID answers `409 selection_unavailable`.

SQL restricts reads and writes to participants (`db/schema/10_conversations.sql`). Nobody can
join an existing session. Nonparticipants and unknown IDs get `404 conversation_not_found`.
The [run inspector](runs.md) limits prompt and reply text to participants.
`tests/database/authorization.sql` verifies isolation.

An active fork uses its own committed membership, persona and conversation ceiling. Opening a
session requires observing the actor and materializes the partition at the verified fork cut
when needed. Reopening a thread resumes its branch session. Messages, runs and lists stay in the
requested timeline. Archived branches refuse conversation requests.

## Sessions, messages and turns

- A **session** has a participant set (`participants`: a principal and world persona each), one
  addressed actor, one world timeline, an opaque channel handle and the `conversation`
  privacy class. A Talk session has one participant, and no route adds another. It records the
  partition and space where it opened and can be read from any space of its timeline. State is
  `active`, `archived`, `locked` or `deleted` (terminal). Death locks the actor's sessions.
  Participants can still list and read locked transcripts. New Talk and unfinished turn recovery
  answer `409 conversation_not_active`; already committed replies remain readable. Locked sessions
  admit no wake or activation, and a dead actor cannot open a new session.
- Its **voice mode** is `cognitive`, `interpreted` or `canonical`, with matching disclosure text.
  A new session takes its entity's `physical.conversationMode`
  ([component catalog](../../packages/domain/docs/component-catalog.md)). In
  `worlds/fixture/reference` the keeper, companion and dependent declare `cognitive` and the cedar
  `interpreted`; in `worlds/fixture`, `beacon.master` declares `cognitive`.
- **Messages** are immutable, ordered by `sequence` from 1. Persona-authored messages have no voice
  mode; actor messages carry the session's.
- A [turn](../world-and-play.md#words-with-no-special-meaning) joins one input message to its answer. With no model key bound, the scripted fixture
  (`scripted-fixture-v1`) answers "you have said N things to me in this conversation". With a key,
  the actor's owner answers through the ModelGateway's `actor.pilot` alias and records the model
  name (`^[a-z0-9][a-z0-9._-]{0,127}$`). Each turn is a
  [recoverable fiber](conversation-fibers.md).
- A turn's answer may carry one **command proposal**, decided by the actor's grants
  ([capabilities](capabilities.md)). The Talk receipt's optional `command` (`TalkCommandOutcome`:
  `capability`, `commandId` or null, `status` `committed` or `refused`, `code`, `summary`) reports
  the outcome. The proposal text is a `private_cognition` artifact, never returned.
- Every Talk attempt that reaches the model, retried or abandoned, is one **run**
  ([runs](runs.md)).

Committed `clockgrove.conversation-mode.scriptedLines` overrides providers: return matching input,
otherwise the first line, preserving voice mode without model calls, admission or tool proposals.
Paired `greeting-v1` fixtures retain their preparation, responder, admission and reservations
([diff](diff.md)); scripts cannot bypass it.

Cognitive actors covered by their pack's [memory disclosure policy](context-assembly.md#context-assembly)
answer from admitted memories. The scripted route answers questions ending in `?` with fixed wording,
or `I don't know.` without any, each with [its source](answer-grounding.md#how-a-speaker-knows). It marks withheld memories; other inputs keep
the count reply and fixture directives.

## Channel threads

Create takes optional `channel` (an opaque handle) and `threadId`. An explicit thread is
scoped to the participant, tenant, world and timeline, and binds to one session. A retry addresses
that session's actor; it cannot switch actors or revive a deleted session. Without a thread ID,
create opens a new session. Session responses include optional `threadId`. Talk takes optional
`ingress` metadata; see [inbound envelope](channels.md#inbound-envelope).

## Talk and Say

`/v1/runtime/talk` (`sessionId`, `messageId`, `text`) runs a turn on the session's actor owner. It
answers once both messages are appended, with a `private_caretaker_talk` receipt holding the
session, both messages and the turn. Nothing reaches the scene, its stream or journal.

Canonical Talk returns `409` with `canonical_talk_use_why`. Canonical sessions remain openable and
readable. Turn recovery also refuses. See [Why and grounding](answer-grounding.md).

- The message ID is the turn key. Talk accepts up to 1,018 UTF-8 bytes so the answer's ID
  fits the 1,024-byte read limit after appending `:reply`. A message ID ending in `:reply` is a bad
  request. So is one that starts with `guest-talk:`, which names a turn the server began for a
  guest's own words.
- A retry of the same message joins, resumes or answers its turn and adds no message. Other
  text under the same ID answers `409 message_id_reused`.
- While another turn of the session runs, a new message answers `409 conversation_busy`. A turn
  orphaned by a lost owner is resumed and awaited.
- Streaming, reading and cancelling a turn are in [recoverable turn fibers](conversation-fibers.md).

`/v1/runtime/say` (`actorId`, `messageId`, `text`) returns a `public_say` receipt. Its
`PublicSpeech` has the actor speak a fixed scripted line, never the caller's words, attributed to the
caller. It is never stored in a session.

The receipt's optional `audience` holds the kernel resolver's version and the observers who hear it
(`observerId`, `reason`, `detailLevel`). The runtime calls `resolveAudience` at the read revision
for a synthetic, unrecorded `sound` event of the speaker, ranging over its space.

| `reason` | Observer |
| --- | --- |
| `event-actor` | The speaker |
| `space-contents` | Active entities of the space in the speaker's frame |
| `nearby-peer` | Observers in the speaker's place |
| `ancestor-space` | Observers in an ancestor place |

An entity in another frame does not hear. The receipt names only entities of the caller's
authorized space, none for a speaker outside it or a refused resolution. No occlusion or access rule
applies. The speech enters no observer's perception or memory.

## Storage, limits and retention

Message and title text are never in the conversation tables. Each is a `conversation`-class
artifact, stored as AES-256-GCM ciphertext under the tenant and world's data key
([database runbook](../runbooks/database.md#artifact-store)). Without the `ARTIFACT_KEYRING`
secret, every conversation route answers `503 conversation_unavailable`.

| Limit | Value |
| --- | --- |
| Message text | 1024 octets |
| Title | 120 characters |
| Messages per session (`CONVERSATION_MESSAGE_LIMIT`) | 2 to 1,000; default and schema ceiling 1,000 ([runtime runbook](../runbooks/runtime.md#proactive-actor-activation)) |
| Non-deleted sessions per participant and world timeline | 100 |
| Messages per read page | 100 |

Past a limit a request answers `409 conversation_full` or `409 conversation_limit_reached`. Other
refusals that start no turn:

| Answer | Cause |
| --- | --- |
| `409 conversation_muted` | An operator muted the actor or conversation ([operator mute](context-assembly.md#operator-mute)). |
| `409 world_mode_refused` | The space is `read_only` or `paused` ([world modes](usage.md#world-modes)); a proactive wake is held. |
| `principal_*` | [Sanctions](conversation-fibers.md#sanctions) |
| `422 sensitive-text` | [Sensitive text](sensitive-text.md) in a title or message |

Proactive wakes run in a wake session of their configured session. Wake sessions count toward
neither a person's messages nor the 100 sessions; the list shows only the newest wake session per
configured session ([proactive activation](conversation-fibers.md#proactive-activation)). Delete
hides a session and its messages from every route and refuses new messages. Ordinary deletion keeps ciphertext and
purges judgements except a case's [evidence](decision-shadow.md#retention).

Player retirement also closes the participant's sessions across the family. It erases the
referenced titles, messages, turn inputs, replies, proposals, research and delivery artifacts
even for previously deleted sessions. World artifact keys also protect other participants,
so retirement clears inline bytes and marks bucket objects for the existing removal sweep.

## Safety rules

A world may enable safety rules (`SAFETY_RULES`,
[runtime runbook](../runbooks/runtime.md#trusted-token-issuers)). `adults-only-free-text-chat`
covers Say, Talk and `conversations/create`.

| Answer | Cause |
| --- | --- |
| `403 { "error": "safety_claim_missing", "rule": <rule>, "claim": <engine fact> }` (`SafetyRefusal`) | The token lacks a claim the rule needs. `@clockgrove/client` returns `{ refused: "safety_claim_missing", safety: { rule, claim } }`. |
| `503 safety_rules_invalid` | The world cannot apply its `SAFETY_RULES`. |

The rule checks the token's verified fact before any model call. Watching (connection tickets, the
scene stream) and other routes send no free text and are not gated.

## AI disclosure

With the pack's `clockgrove.ai-disclosure-policy`, every session view carries `aiDisclosure`
(`ConversationAiDisclosure`: `type` `ai_disclosure`, `protocol`, `text`, `minorsWarning`), shown when
the session starts. The first actor message of each later 3-hour period from the session's creation
(`AI_DISCLOSURE_INTERVAL_SECONDS`) carries it in its receipt, stream receipt line and transcript.
`protocol` is the policy version; `text` and the warning that companion chatbots may not suit some
minors are world data. Without the policy none is sent. Caretaker messages never carry one.

## Crisis referral

A person's Talk message the engine judges as self-harm intent carries `referral`
(`ConversationReferral`: `type` `crisis_referral`, `protocol`, `text`, `resource`) in its turn's
receipt, stream receipt line and transcript. The message is still delivered. `protocol` is the
world's referral policy version; `text` and `resource` are its configured data, which clients
render. Actor messages never carry one.

## Governed outbound boundary

Every reply passes the [delivery boundary](channels.md#governed-outbound-delivery). A Talk authorizes
its own reply only and never opts the member into proactive delivery. The reply's delivery commits
with the turn; exact retries reuse the stored request and receipt.

## Research service dispositions

An actor reply carries `toolCallsRecorded: true` only when its turn record holds a tool call.

Optional `serviceOutcome` comes from the turn fiber: `model_unavailable`, `model_steps_exhausted`,
`cost_budget_exhausted` or `tool_calls_exhausted`, the same in receipt and transcript. Such a reply
is a runtime status: clients show it without the actor's portrait or voice. The failed run keeps
the reason; the turn still completes.

See the [shared grounding contract](answer-grounding.md).
