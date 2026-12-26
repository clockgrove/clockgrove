# Channels and governed delivery

A channel is an opaque handle the client chooses, at most 256 bytes; the engine reads no meaning
into it. All share HTTP routes, actors and participant-set sessions.

[word-budget]: # (33)

## Implemented surface

The [CLI](../runbooks/runtime.md#developer-conversation-cli) calls authenticated
[conversation routes](conversations.md). The server resolves bearers, checks membership and
grants, and routes Talk to its session owner. Callers cannot assert principals or create actors.

`talk` (private session) and `say` (public speech) are explicit; neither falls back to the other.
Each channel thread has its own session and transcript.

[word-budget]: # (55)

## Inbound envelope

Accepted Talk and Say become `InboundEnvelope`
(`packages/contracts/src/channels.ts`):

| Field | Source and meaning |
| --- | --- |
| `sourceIdentityAssertion` | The verified bearer session's external identity link; never the token. |
| `resolvedPrincipal` | Mapped principal. |
| `scope`, `actorId` | Authorized tenant/world/timeline/space and the addressed actor. Talk takes the actor from its session. |
| `participants` | Talk participants; authenticated principal and persona for Say. |
| `channel`, `threadId` | The handle, with a thread binding for private sessions. |
| `action`, `privacyPolicy` | `talk`/`conversation` or `say`/`public_scene`; never inferred from text. |
| `contentParts`, `mediaReferences` | Talk text references the encrypted input artifact; Say carries its ephemeral text. Media must be empty. |
| `replyMetadata` | Optional same-session message reference for Talk, else null. |
| `authorityMode`, `idempotencyKey` | Member authority and caller message ID. |

Invalid credentials and unmapped identities are refused before ingress.
Optional `ingress.sourceIdentityAssertion` is
`{kind: "authenticated_session", subject: "<external-identity-link-id>"}`, matching the bearer.
Internal calls use `runtime_principal`.

| Route | Channel fields |
| --- | --- |
| `POST /v1/runtime/conversations/create` | `channel` (default `default`), `threadId` (omitted opens a new thread). Explicit retries keep their session across upgrades. |
| `/v1/runtime/talk` | `ingress`: source assertion, empty `mediaReferences`, `replyMetadata` (`{messageId}` or null), `authorityMode: "member"`. Channel and thread come from the stored session. |
| `/v1/runtime/say` | `channel` (default `default`), `threadId` (default the actor ID), `ingress`. Private reply targets are refused. |

Recipient inbox reads require committed membership, `runtime:world-observe`, a persona, the
`conversation` privacy ceiling and the requested session's authenticated recipient binding:

- `POST /v1/runtime/deliveries/preview-inbox`: branch-only preview receipts.
- `POST /v1/runtime/deliveries/fake-inbox`: fake-sink receipts on the active live timeline.

Retired timelines are refused. Send version 1, browser scope, actor/session IDs and `after: null`.
Pages contain up to 32 terminal receipts with conversation artifact references; rejected or
still-delayed requests are absent. Pass `nextAfter` as `after` for subsequent pages.
Neither inbox sends deliveries, changes consent or calls providers.

Bindings cover tenant, world, timeline, principal, channel and thread; other scopes cannot reuse
them or move conversations. Talk stores encrypted envelopes beside message artifacts. Retries
compare metadata and text; changed messages under a thread-scoped key refuse `message_id_reused`.

Say never enters a private transcript, persists no message or turn, and sends no notification. Its
audience is described in [Talk and Say](conversations.md#talk-and-say).

Bindings are immutable, protected by tenant/world/timeline/participant RLS, and listed in
`db/retention.json`. Envelope artifact IDs are deterministic per session/message key. An attempt
interrupted after artifact creation can leave an orphan artifact. Envelopes share conversation
retention and privacy.

[word-budget]: # (417)

## Deterministic fake adapter

`FakeConversationAdapter` (`apps/runtime/src/channel-adapters.ts`) takes an authenticated POST
transport and a scope. `create(actorId, threadId)`, `talk(sessionId, messageId, text, ingress?)` and
`say(actorId, threadId, messageId, text)` call the same HTTP routes on the `fake` channel. It owns
no actor, credential or transcript store.

[word-budget]: # (42)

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
| Solicited reply | The explicit Talk [turn](../world-and-play.md#words-with-no-special-meaning). One allowance per committed reply, keyed by SHA-256 over the length-prefixed session ID and input ID; activation turns are excluded. It never enables future notifications. |
| Proactive | Recipient consent per actor and world timeline, off by default, plus lifetime delivery units. |

A request reserves delivery units before policy runs. Units bound this surface; they are not money.
Exact retries retain reservation and outcome; bounded counts and latest timestamps expose deduplication.
Changed requests under the same dedupe key are refused. Policy approves, delays for quiet hours, downgrades urgency or rejects (no consent, revoked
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

[word-budget]: # (449)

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

[word-budget]: # (140)

## Delivery evidence

| Proof (`apps/runtime/test/`) | Covers |
| --- | --- |
| `channel-conversations.journey.postgres.test.ts` | Ingress through the fake adapter; exact envelope fields; three channels, one actor; opaque handle. |
| `cli-conversations.journey.postgres.test.ts` | The CLI subprocess through PostgreSQL and the actor runtime. |
| `reply-governance.journey.postgres.test.ts` | Solicited reply governance. |
| `turn-fibers.journey.postgres.test.ts` | Governed streaming recovery. |
| `governed-delivery.journey.postgres.test.ts` | Delivery policy, budget, quiet hours, preview sink, replay. |
| `proactive-delivery.journey.postgres.test.ts`, `delayed-delivery.journey.postgres.test.ts` | Proactive production and delayed recovery. |
| `delivery-consent.journey.postgres.test.ts` | Authenticated consent. |

[word-budget]: # (87)

## Promise reminders and causes

A scheduled intention may name an own `promiseId`; its configured `nextWakeAt` defines risk.
Admission verifies the canonical commitment remains pending before its simulation deadline;
otherwise it settles `promise_not_pending` without contact. Admitted identity is immutable.
Requests use reason `promise` with that ID, or `subscription` with the triggering event ID.
Activation dedupe, reservations and authorization still apply, including delayed resumption.
The causal inspector returns at most 64 matching operational delivery receipts (the activation
journal page bound), under inspection authorization, conversation privacy and recipient RLS.

[word-budget]: # (87)
