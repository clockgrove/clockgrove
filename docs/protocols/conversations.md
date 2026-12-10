# Private conversations

A person holds private Talk sessions with an actor. Each session has its own ordered history in
PostgreSQL, is attributed to the person's world persona, and survives client restarts and owner
eviction. Talk is private to the addressed actor and never becomes spatial speech. Public Say is a
separate command.

[conversations.openapi.json](conversations.openapi.json) describes the HTTP surface;
`apps/runtime/test/conversations.journey.postgres.test.ts` checks that the runtime serves exactly
its paths. The [developer CLI](../runbooks/runtime.md#developer-conversation-cli) uses the same
routes on the `cli` channel ([channels](channels.md)).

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

SQL scopes rows to the session's participant set (`db/schema/10_conversations.sql`). A member sees
and changes only sessions they participate in, and cannot join an existing one. Another member gets
`404 conversation_not_found` for every session ID, as for an unknown one. The
[run inspector](runs.md) shows prompt and reply text only to participants. `tests/database/authorization.sql`
attacks this.

An active fork uses its own committed participant membership, persona and conversation ceiling.
To open a session the participant must also be able to observe the addressed actor. Opening the
first session materializes its partition at the verified fork cut when needed. Opening the same
channel thread again on that fork resumes the branch session. Messages, runs and session lists
remain in the requested timeline. An archived branch accepts no further conversation requests.

## Sessions, messages and turns

- A **session** has a participant set (`participants`: a principal and world persona each), one
  addressed actor, one world timeline, a `browser`, `cli` or `fake` channel and the `conversation`
  privacy class. A Talk session has one participant, and no route adds another. It records the
  partition and space where it opened and can be read from any space of its timeline. State is
  `active`, `archived`, `locked` (reserved) or `deleted` (terminal).
- Its **voice mode** is `cognitive`, `interpreted` or `canonical`, with matching disclosure text.
  A new session takes the voice its entity declares in `physical.conversationMode`
  ([component catalog](../../packages/domain/docs/component-catalog.md)). In
  `worlds/fixture/reference` the keeper, companion and dependent declare `cognitive` and the cedar
  `interpreted`; in `worlds/fixture`, `beacon.master` declares `cognitive`.
- **Messages** are immutable and ordered by `sequence` from 1. A person's message is authored by the
  persona and has no voice mode. An actor message carries the session's voice mode.
- A **turn** joins one input message to its answer. With no model key bound, the scripted fixture
  (`scripted-fixture-v1`) answers "you have said N things to me in this conversation". With a key,
  the actor's owner answers through the ModelGateway's `actor.pilot` alias and records the model
  name (`^[a-z0-9][a-z0-9._-]{0,127}$`). Each turn is a
  [recoverable fiber](conversation-fibers.md).
- A turn's answer may carry one **command proposal**, decided by the actor's grants
  ([capabilities](capabilities.md)). The Talk receipt's optional `command` (`TalkCommandOutcome`:
  `capability`, `commandId` or null, `status` `committed` or `refused`, `code`, `summary`) reports
  the outcome. The proposal text is a `private_cognition` artifact and is never returned.
- Every Talk attempt that reaches the model is one **run**, including retried and abandoned
  attempts ([runs](runs.md)).

A cognitive actor named in its pack's [memory disclosure policy](context-assembly.md#context-assembly)
answers a question from its own admitted memories. The scripted route uses a fixed wording for
questions ending in `?` and says `I don't know.` when none are admitted. A reply with withheld
memories says that it is withholding something. Other scripted inputs keep the count reply and
fixture directives.

## Channel threads

Create takes optional `channel` (`browser`, `cli` or `fake`) and `threadId`. An explicit thread is
scoped to the participant, tenant, world and timeline, and binds to one session. A retry addresses
that session's actor; it cannot switch actors or revive a deleted session. Without a thread ID,
create opens a new session. Session responses include optional `threadId`. Talk takes optional
`ingress` metadata; see [inbound envelope](channels.md#inbound-envelope).

## Talk and Say

`/v1/runtime/talk` (`sessionId`, `messageId`, `text`) runs a turn on the session's actor owner. It
answers once both messages are appended, with a `private_caretaker_talk` receipt holding the
session, both messages and the turn. Nothing reaches the scene, its stream or the journal.

- The message ID is the turn key. The answer's ID is the message ID plus `:reply`, so a message ID
  ending in `:reply` is a bad request.
- A retry of the same message joins, resumes or answers the same turn and adds no message. Other
  text under the same ID answers `409 message_id_reused`.
- While another turn of the session runs, a new message answers `409 conversation_busy`. A turn
  orphaned by a lost owner is resumed and awaited instead.
- Streaming, reading and cancelling a turn are in [recoverable turn fibers](conversation-fibers.md).

`/v1/runtime/say` (`actorId`, `messageId`, `text`) returns a `public_say` receipt. Its
`PublicSpeech` has the actor speak a fixed scripted line, never the caller's words, attributed to the
caller. It is never stored in a session.

The receipt's optional `audience` holds the kernel resolver's version and the observers who hear it
(`observerId`, `reason`, `detailLevel`). The runtime calls `resolveAudience` at the read revision
for a synthetic, unrecorded `sound` event of the speaker in its space and place. No `sound` range
applies, so the space is the range.

| `reason` | Observer |
| --- | --- |
| `event-actor` | The speaker |
| `space-contents` | Active entities of the space in the speaker's frame |
| `nearby-peer` | Observers in the speaker's place |
| `ancestor-space` | Observers in an ancestor place |

Range checks hold only within one frame, so an entity in another frame does not hear. The receipt
names only entities of the caller's authorized space; a speaker outside it names none. No occlusion
or access rule applies. A refused resolution names no observer. The speech does not enter observers'
perception or memory.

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
| `409 world_mode_refused` | The space is `read_only` or `paused` ([world modes](usage.md#world-modes)); a proactive wake there is held. |

Proactive wakes run in a wake session of their configured session. Wake sessions count toward
neither a person's messages nor the 100 sessions; the list shows only the newest wake session per
configured session ([proactive activation](conversation-fibers.md#proactive-activation)). Delete
hides a session and its messages from every route and refuses new messages. Rows and ciphertext stay
until the data key is crypto-shredded (`db/retention.json`).

## Safety rules

A world may enable safety rules (`SAFETY_RULES`,
[runtime runbook](../runbooks/runtime.md#trusted-token-issuers)). A free-text rule such as
`adults-only-free-text-chat` covers Say, Talk and `conversations/create`.

| Answer | Cause |
| --- | --- |
| `403 { "error": "safety_claim_missing", "rule": <rule>, "claim": <engine fact> }` (`SafetyRefusal`) | The token lacks a claim the rule needs. `@clockgrove/client` returns `{ refused: "safety_claim_missing", safety: { rule, claim } }`. |
| `503 safety_rules_invalid` | The world cannot apply its `SAFETY_RULES`. |

Other routes send no free text and are not gated: a player can still read, archive and delete their
sessions and cancel their turns.

## Governed outbound boundary

Every reply passes the [delivery boundary](channels.md#governed-outbound-delivery). A Talk authorizes
its own reply only and never opts the member into proactive delivery. The reply's delivery commits
with the turn; exact retries reuse the stored request and receipt.

## Research service dispositions

An actor reply carries `toolCallsRecorded: true` exactly when its turn recorded a tool call; the
field is absent otherwise. It is read from the turn record, not the reply text.

Optional `serviceOutcome` comes from the turn fiber: `model_unavailable`, `model_steps_exhausted`,
`cost_budget_exhausted` or `tool_calls_exhausted`. The receipt and reloaded transcript carry the same
value. Such a reply is a runtime status, not actor speech: clients show it without the actor's
portrait or voice. The failed run keeps the reason; the turn completes so the next message proceeds.

## Shared answer grounding contract

`AnswerGrounding` and `decodeAnswerGrounding` provide the shared grounding contract for
`cognitive`, `interpreted`, `canonical`, `inspectable` and `reactive` answers. This additive
contract is the foundation for runtime adoption; existing conversation messages do not yet
carry it.

The envelope requires `mode`, a decimal `groundedRevision`, `citations`, `uncertainty`
(`none`, `uncertain`, `unknown` or `withheld`), and `sessionScope` (the browser `scope` and a
`sessionId`, null outside a conversation). Citations identify a `journal_event` by `eventId`
or a `state_fact` by `objectId`, `path` and decimal `revision`; each declares `privacyClass`.
The decoder rejects missing fields, unknown fields and interpreted private-cognition citations.
An empty citation list explicitly represents no cited evidence. Cognitive answers may remain
uncertain or withhold evidence. A citation is not permission to read it; the producing runtime
must resolve inspection citations against admitted journal events or state facts under the
existing reader ceiling. Decoding identifiers alone does not establish that resolution.
