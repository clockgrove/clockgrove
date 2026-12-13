# Channels and governed delivery

`browser`, `cli` and `fake` share authenticated HTTP routes, canonical actors and participant-set
sessions. There is no external messaging provider.

## Implemented surface

The developer CLI, `node scripts/runtime-chat.mjs`, calls the authenticated conversation routes and
the public Say route ([CLI runbook](../runbooks/runtime.md#developer-conversation-cli),
[conversations](conversations.md)). The server resolves the bearer to the principal and world
persona, checks membership and grants, and routes Talk to the session's actor owner. A caller cannot
assert a principal, pick another principal or create an actor.

`talk` (private session) and `say` (public speech) are explicit; neither falls back to the other.
Each channel thread has its own session and transcript.

## Inbound envelope

The server normalizes each accepted Talk or Say into `InboundEnvelope`
(`packages/contracts/src/channels.ts`):

| Field | Source and meaning |
| --- | --- |
| `sourceIdentityAssertion` | The verified bearer session's external identity link; never the token. |
| `resolvedPrincipal` | The principal from the identity mapping. |
| `scope`, `actorId` | Authorized tenant/world/timeline/space and the addressed actor. Talk takes the actor from its session. |
| `participants` | The session participant set for Talk; the authenticated principal and persona for Say. |
| `channel`, `threadId` | `browser`, `cli` or `fake`, with a thread binding for private sessions. |
| `action`, `privacyPolicy` | `talk`/`conversation` or `say`/`public_scene`; never inferred from text. |
| `contentParts`, `mediaReferences` | Talk text references the encrypted input artifact; Say carries its ephemeral text. Media must be empty. |
| `replyMetadata` | Optional same-session message reference for Talk, else null. |
| `authorityMode`, `idempotencyKey` | Member authority and the caller's message ID. |

An invalid credential, or an external identity with no principal mapping, is refused before ingress.
Optional `ingress.sourceIdentityAssertion` is
`{kind: "authenticated_session", subject: "<external-identity-link-id>"}` and must match the
verified bearer. Internal calls with no external identity use a `runtime_principal` source.

| Route | Channel fields |
| --- | --- |
| `POST /v1/runtime/conversations/create` | `channel` (default `browser`), `threadId` (omitted opens a new thread). An explicit thread retry returns the same session. |
| `/v1/runtime/talk` | `ingress`: source assertion, empty `mediaReferences`, `replyMetadata` (`{messageId}` or null), `authorityMode: "member"`. Channel and thread come from the stored session. |
| `/v1/runtime/say` | `channel` (default `browser`), `threadId` (default the actor ID), `ingress`. Private reply targets are refused. |

A recipient reads a preview session’s recorded deliveries with
`POST /v1/runtime/deliveries/preview-inbox`. Send version 1, the browser scope, actor and session
IDs, and `after: null` for the first page. Each page returns up to 32 preview receipts with their
conversation artifact references. Pass `nextAfter` back as `after` while another page exists.
The read requires a committed membership on the branch with `runtime:world-observe` and the
`conversation` privacy ceiling, plus the recipient binding for the requested session.

A recipient reads a live session's recorded fake-sink deliveries with
`POST /v1/runtime/deliveries/fake-inbox`, using the same request and pagination shape.
This read requires `runtime:world-observe`, a persona and `conversation` privacy access,
and the authenticated recipient binding for the requested session. It returns only terminal
fake-sink receipts on the active live timeline; rejected or still-delayed requests are absent.
Branch and retired timelines are refused. Preview reads remain branch-only.
Neither inbox sends a delivery, changes consent or calls a provider.

A thread binding covers tenant, world, timeline, principal, channel and thread. No other member or
scope can reuse it, and it never moves a conversation or creates an actor. Talk stores the encrypted
envelope beside the message artifact. Retries compare normalized metadata as well as text. The
idempotency key is scoped to the session's thread; a changed message under it is refused
`message_id_reused`.

Say never enters a private transcript, persists no message or turn, and sends no notification. Its
audience is described in [Talk and Say](conversations.md#talk-and-say).

Bindings are immutable, protected by tenant/world/timeline/participant RLS, and listed in
`db/retention.json`. Envelope artifact IDs are deterministic per session/message key. An attempt
interrupted after artifact creation can leave an orphan artifact. Envelopes share conversation
retention and privacy.

## Deterministic fake adapter

`FakeConversationAdapter` (`apps/runtime/src/channel-adapters.ts`) takes an authenticated POST
transport and a scope. `create(actorId, threadId)`, `talk(sessionId, messageId, text, ingress?)` and
`say(actorId, threadId, messageId, text)` call the same HTTP routes as the other channels, with the
`fake` channel. It owns no actor, credential or transcript store.

## Governed outbound delivery

`DeliveryRequested` is the internal boundary for every outbound message. It carries scope, actor and
session, recipient principal and channel binding, reason (response, event, goal, promise or
subscription), urgency, encrypted content artifact, privacy class, consent and policy versions,
dedupe key, quiet-hour behavior and budget reservation. No actor calls a provider.

Checks on every request:

- The session, participant, binding, current membership and scoped content artifact must be valid.
- Content must be an actor message artifact from the same session.
- Private delivery keeps conversation privacy; an urgency downgrade never makes it public.
- A muted actor or conversation is rejected with `actor_muted`, at request or when due
  ([operator mute](context-assembly.md#operator-mute)).
- Death locks sessions. Their delayed deliveries (including promises) record `actor_dead` on
  the next sweep, even during quiet hours, retaining requests and reservations without sending
  or keeping the alarm alive. Death also disables activation configurations with
  `deathDisposition: actor_dead` and completes pending or deferred activations with `actor_dead`.

| Kind | Authority and budget |
| --- | --- |
| Solicited reply | The explicit Talk turn. One allowance per committed reply, keyed by SHA-256 over the length-prefixed session ID and input ID; activation turns are excluded. It never enables future notifications. |
| Proactive | Recipient consent per actor and world timeline, off by default, plus lifetime delivery units. |

A request reserves delivery units before policy runs. Units bound this surface; they are not money.
An exact retry reuses its reservation and outcome; a changed request under the same dedupe key is
refused. Policy approves, delays for quiet hours, downgrades urgency or rejects (no consent, revoked
consent, exhausted budget).

Quiet hours use the recipient's IANA timezone, including overnight ranges. Delay stores a pending
decision. The actor's activation alarm checks every minute while delayed requests remain. Each
callback persists its successor first, resumes up to 16 requests in turn and rotates a cursor. A
resumed request rechecks consent and membership. Retried callbacks reuse the reservation and add no
receipt. Deleted sessions and revoked membership cannot dispatch or keep the alarm alive.

| Timeline | Sink |
| --- | --- |
| Live | Deterministic fake sink (PostgreSQL receipt) |
| Branch | Isolated preview sink; a caller cannot make it live |
| Replay | Reads the stored receipt; reserves and sends nothing |

Consent, reservations and deliveries are scoped by tenant, world, timeline, actor and recipient,
with RLS and retention entries. Sink history references encrypted artifacts, never plaintext. A
reply's reservation, decision and receipt commit with its messages. Text delta frames stream only
after that commit; an interrupted stream resumes the committed turn with no new model call or
receipt.

## Recipient consent HTTP surface

`POST /v1/runtime/deliveries/consent`, version 1:

| Field | Meaning |
| --- | --- |
| `tenantId`, `worldId`, `timelineId`, `spaceId` | Authorized scope. |
| `actorId`, `sessionId` | The actor and a session of the caller's with it. |
| `consent.enabled` | Opt-in; off until set. Configuring a wake does not opt in. |
| `consent.timezone` | IANA timezone. |
| `consent.quietHours` | Null or `{startMinute, endMinute}` from local midnight; equal values disable quiet hours. |
| `consent.budgetLimit` | Lifetime delivery units; cannot fall below units already reserved. |

It needs the verified bearer, `runtime:world-observe`, the `conversation` privacy category and
session participation. The recipient is always the caller. A session for another actor, member or
timeline is refused. The answer is the stored consent with its version and cumulative reservations.
There is no CLI consent command.

## Delivery evidence

| Proof (`apps/runtime/test/`) | Covers |
| --- | --- |
| `channel-conversations.journey.postgres.test.ts` | Ingress through the fake adapter; exact envelope fields; browser, CLI and fake threads on one actor. |
| `cli-conversations.journey.postgres.test.ts` | The CLI subprocess through PostgreSQL and the actor runtime. |
| `reply-governance.journey.postgres.test.ts` | Solicited reply governance. |
| `turn-fibers.journey.postgres.test.ts` | Governed streaming recovery. |
| `governed-delivery.journey.postgres.test.ts` | Delivery policy, budget, quiet hours, preview sink, replay. |
| `proactive-delivery.journey.postgres.test.ts`, `delayed-delivery.journey.postgres.test.ts` | Proactive production and delayed recovery. |
| `delivery-consent.journey.postgres.test.ts` | Authenticated consent. |
