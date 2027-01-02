# Usage events

A developer bills their own players from the usage their world reports. Clockgrove reports usage and
never handles money: no price, cost, currency, balance, payment provider or account is part of a
usage event or the engine.

## Player erasure

In erasure-enabled worlds a run step uses `run_step:` followed by the SHA-256 hex digest of the UTF-8 source key below. This keeps the meter identifier stable when the player leaves. Other sources already use opaque keys.

A confirmed request replaces the player's principal and session with `system:anonymous-visitor` in that town and its private worlds. All erased players in a world share this identity. Persona, run and root run are cleared. Late events during cleanup receive the same treatment. Event sequence, time, model and amounts survive, so world, UTC day and tenant totals stay the same. Player reconciliation ends and the player's reservations and individual budget tallies are removed.

## Where usage comes from

Usage events derive only from durable engine records. Deferred triggers (`db/schema/13_usage.sql`)
write each when its source row commits. No role may insert, update or delete one.

| Category     | Written when                                                      | Source             |
| ------------ | ----------------------------------------------------------------- | ------------------ |
| `model_call` | A run's `model_attempt` step ends, whatever its status            | `run_steps`        |
| `tool_call`  | A run's `tool_execution` step is recorded (remote MCP included)   | `run_steps`        |
| `model_call` | `memory.selection` settles before the run (null run ID) | `run_step` |
| `delivery`   | A delivery sink records its receipt                               | `delivery_sink_receipts` |
| `model_call` | A wake-triage decision outside any run finishes                   | `wake_triage`      |
| `model_call` | A moderation-shadow decision outside any run finishes             | `moderation_shadow` |
| `model_call` | An actor-reply shadow judges a reply (`ACTOR_REPLY_SHADOW_CONFIG` bound) | `actor_reply_shadow` |
| `model_call` | A turn's claimed `scene.reference` decision is recorded, or its turn ends | `scene_reference`  |
| `offer_shown` | An offer is first shown in a session                             | `offer_presentation` |
| `offer_chosen` | The session's player chooses it                                 | `offer_presentation` |

## Shape

| Field         | Meaning                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------- |
| `eventId`     | From the source key: `run_step:<runId>:<step>`, `delivery:<sha256>`, `<shadow source or memory_selection>:<sha256 of [sessionId, messageId]>`, `<offer category>:<sha256 of [sessionId, offerId]>`. |
| `sequence`    | Feed order, a decimal string, in commit order within a timeline. |
| `worldId`, `timelineId`, `spaceId` | Where it was used.                                              |
| `category`, `source` | From the table above; a delivery's source is `delivery_receipt`.                   |
| `resource`    | The model, capability, delivery sink or offer id.                                         |
| `status`, `outcomeCode` | The source's disposition. A tool call refused before dispatch or simulated reads `refused` or `simulated`. |
| `principalId`, `personaId` | The player and persona; a delivery has the recipient and `null` persona.     |
| `actorId`, `sessionId`, `runId`, `rootRunId` | A reply delivery's run is the run that committed the reply. Shadows, offers and deliveries for no message have `null` run and root. |
| `quantities`  | Native quantities (below).                                                                |
| `occurredAt`, `worldTime` | Wall time the use ended; committed simulation time (decimal string or `null`). |

| Category | Quantities |
| --- | --- |
| `model_call` | `inputTokens`, `cachedInputTokens`, `cacheWriteInputTokens`, `outputTokens`, `reasoningTokens`, `calls` |
| `tool_call` | `calls`: 1 if dispatched, else 0 |
| `delivery` | `deliveries` (1) |
| `offer_shown`, `offer_chosen` | `offers` (1); no budget counts them |

Runs count each provider attempt and its reply's [judge](answer-grounding.md#how-a-speaker-knows),
including retries, once across recommits.
Shadows and memory selection count dispatches and reported tokens, zero before dispatch.
Interrupted shadows report `null` quantities. Interrupted selectors settle with one
call and unknown tokens after dispatch.

`cachedInputTokens` and `cacheWriteInputTokens` are parts of `inputTokens`; `reasoningTokens` is part
of `outputTokens`. Never add a part to its total. A `null` quantity is unknown, never zero.

## Identity and forwarding

`eventId` is unique per tenant; use it as the meter's dedup key. `@clockgrove/contracts`
(`usage-forwarding.ts`) builds request bodies without `null` quantities:

| Platform | Builder | Mapping |
| --- | --- | --- |
| Stripe | `toStripeMeterEvents(event, { customer, meters })` (async) | One meter event per metered known quantity; `identifier` = SHA-256 hex of `<eventId>:<quantity>`; `timestamp` in Unix seconds (Stripe accepts 35 days back); `payload` = `{ stripe_customer_id, value }`. |
| OpenMeter | `toCloudEvent(event)` | CloudEvents 1.0: `id` = `eventId`, `source` = `clockgrove/<worldId>/<timelineId>`, `type` = `clockgrove.usage.<category>`, `subject` = `principalId`, `time` = `occurredAt`, `data` = known quantities and attribution. OpenMeter dedupes on `source` + `id`. |
| Lago | `toLagoEvent(event, { externalSubscriptionId, codes })` | Returns null (no event) when `codes` has no entry for the category. `transaction_id` = `eventId`, `external_subscription_id` from the option, `code` = the category's metric, `timestamp` = `occurredAt` in Unix seconds, `properties` = known quantities. |

A meter that prices cached or reasoning tokens separately must meter the disjoint parts.

## Query

`POST /v1/runtime/usage/query` reads one space's usage:

```json
{
  "version": 1,
  "tenantId": "…", "worldId": "…", "timelineId": "…", "spaceId": "…",
  "principalId": "principal-…",
  "from": "2026-11-01T00:00:00.000Z",
  "to": "2026-12-01T00:00:00.000Z",
  "after": "41",
  "limit": 100
}
```

`principalId` is optional. The window is `[from, to)` on `occurredAt`; give both or neither. The
answer is `{ "events": [...], "next": "<sequence>" | null }` in `sequence` order, at most `limit`
(100); pass `next` as `after`. It needs `runtime:world-inspect` and the `operator_evidence` ceiling,
and is audited as `usage-events` under the inspector rate limit. Events hold no conversation content.

## Feed

Without a window the query is the feed. A later commit never takes a lower `sequence` within a
timeline, so a reader that keeps its last `sequence` never skips an event.

## Webhooks

`POST /v1/runtime/usage/webhook` registers where the space's usage is posted:

```json
{ "version": 1, "tenantId": "…", "worldId": "…", "timelineId": "…", "spaceId": "…",
  "url": "https://billing.example/clockgrove" }
```

It answers `{ "webhookId": "…", "url": "…", "signingSecret": "whsec_…" }`.

- **Authority:** `runtime:usage-webhook` plus the query's grant and ceiling, else 403. An actor or
  `system:` identity never qualifies ([capabilities](capabilities.md#runtime-grants-outside-the-registry)).
  Posting stops once the registrar loses any of these.
- **One per space:** registering again replaces the URL and keeps ID, cursor and secret;
  `"url": null` disables. A new or re-enabled webhook starts after the newest event.
- **URL:** `https`, public host name (no IP, single label, credentials, `localhost`, `.local`,
  `.internal`, `.home`, `.lan`, `.arpa`, `.test`, `.invalid`), at most 2048 bytes, stored
  normalised. Otherwise 400 `invalid_inspection_request`.
- **Audit:** subject `usage-webhook`, entry the URL's origin or `disabled`, in the same transaction;
  kept 90 days.
- **Secret:** `whsec_` plus base64 HMAC-SHA256 of the webhook ID under `USAGE_WEBHOOK_SECRET`;
  Clockgrove stores none. Live registration without that secret answers 503 `inspector_unavailable`.

An active branch member with the same grants registers a preview callback with a null signing secret. A preview page advances its cursor and records the message ID and source event IDs together in the local fixture.

The 5-minute recovery cron posts live events (`apps/runtime/src/usage-webhooks.ts`):

| Bound | Value |
| --- | --- |
| Due webhooks per sweep | 100, a page each in turn |
| Events per post | 100 |
| Post timeout | 10 s |
| No new post after | 60 s into the sweep |
| Retry wait | 2, 4, 8 … s, at most 300 s |

```json
{ "type": "usage.events", "events": [ { "eventId": "…", "sequence": "42", … } ] }
```

Posts are signed per [Standard Webhooks](https://www.standardwebhooks.com/), e.g.
`new Webhook(secret).verify(body, headers)`. `webhook-id` is
`<webhookId>:<first sequence>:<last sequence>`. A 2xx moves the cursor; anything else resends the
identical body and `webhook-id` unless a player was erased between attempts. In that case the same sequence range and identifiers carry the anonymous attribution on retry. Delivery is at least once and in order; dedupe on `eventId`.

## Admission before spend

**One check goes on when a budget is spent.** The [live crisis referral](decision-shadow.md#live-crisis-referral)
judge is held to no budget, mode or hook and uses up no budget, so that none of them leaves a person in crisis
without the world's referral. It makes at most two calls a Talk turn, one for the person's message and, if that
refers them, one for the reply. Each costs at most `maxCostMicrousd` (1,000, a tenth of a US cent, unless the operator
[sets it](../runbooks/runtime.md#crisis-referral)). [Model costs](model-costs.md) list them as `crisis-referral`.
Standalone speech and writing get one check under the same limit. Its `speech-crisis-referral`
cost record belongs to the space without a conversation session and omits label and confidence.
A turn the world refuses, as while it is `paused` or `read_only`, starts none.

The engine asks before a turn's every model call, fallback and tool execution, and before each shadow's and
the [personal-details](personal-details.md#the-doors) judge's model call. Order: the space's
[world mode](#world-modes), budgets, then hook. A tool call is asked once, before its effect intent.

A live turn whose model call is refused returns `usage_refused`. Its model step ends `failed`
with `usage_refused`, and its event has zero quantities. A refused tool call is
recorded `refused` with `usage_refused`, the model's result. A refused shadow fails
with `usage_refused:<cause>`. Step summaries name the cause.

| Cause                          | When                                                               |
| ------------------------------ | ------------------------------------------------------------------ |
| `world_mode_restricted`, `world_mode_paused` | The space's mode refuses spend.                      |
| `usage_budget_exhausted`       | One more call would pass a budget, or its tokens are used up.      |
| `preview_model_budget_exhausted` | The fork has spent its model limit, or the author gave it zero units. The turn returns `model_unavailable`. |
| `usage_budget_unknown`         | The tally met an unknown quantity since the budget was last set.   |
| `usage_admission_refused`      | The hook answered `admit: false`; its reason follows the cause.    |
| `usage_admission_unavailable`  | No valid 2xx within 2 s, or the registrar lost the authority.      |

### Budgets

A [private world](private-worlds.md#the-operators-limits) spends within its town's budgets.

`POST /v1/runtime/usage/budget` sets one budget and answers `{ "budgets": [...] }`:

```json
{ "version": 1, "tenantId": "…", "worldId": "…", "timelineId": "…", "spaceId": "…",
  "budget": { "scope": "player", "category": "model_call", "quantity": "calls",
              "period": "day", "limit": 200 } }
```

| Field | Values |
| --- | --- |
| `scope` | `world`, `player` or `session`. `world` and `player` count the whole world but refuse only in their space. |
| `category`, `quantity` | `model_call` with `calls`, `inputTokens` or `outputTokens`; `tool_call` with `calls` |
| `period` | `day` (UTC) or `total` |
| `limit` | Maximum in the period; `null` turns it off |

A space holds at most 24 budgets, one per combination. Setting one needs `runtime:world-operate` plus
the query's grant and ceiling; it is audited as `usage-budget`. Counting starts when the scope and
period are first budgeted and continues while off.

Admission locks the world, checks budgets and reserves one call per session,
category and source. Committing usage adds actual quantities and releases the reservation.
Uncaptured reservations expire after 300 s. A `calls` budget counts held reservations,
preventing concurrent overruns. A picture, a play or a sent file's check is one job of several calls,
admitted once for the most it may make, or for as many as a `calls` budget has room for. Too few to
finish refuses the job. The media factory stops at that number and reports the calls it made, which are
the ones counted. A mode or hook answer that changes meanwhile holds from the next job. Token budgets admit below the limit, which the admitted
call may exceed. Unknown quantities block their budget until reset.

### Admission hook

`POST /v1/runtime/usage/admission-hook` registers the space's one hook (`"url": null` disables):

```json
{ "version": 1, "tenantId": "…", "worldId": "…", "timelineId": "…", "spaceId": "…",
  "url": "https://billing.example/clockgrove/admit" }
```

It answers `{ "hookId": "…", "url": "…", "signingSecret": "whsec_…" }`. Authority, URL rules,
secret and the 503 are as for [webhooks](#webhooks); audit subject `usage-admission-hook`. While
the registrar lacks authority, the space's every call is refused `usage_admission_unavailable`.

A preview registration returns a null signing secret. The branch uses its own model call budget and recorded admission decision.

Each live admission the budgets pass is posted, signed like webhooks:

```json
{ "type": "usage.admission",
  "admission": { "category": "model_call", "source": "run_step", "resource": "…",
                 "worldId": "…", "timelineId": "…",
                 "spaceId": "…", "principalId": "…", "personaId": "…", "actorId": "…",
                 "sessionId": "…", "runId": "…" } }
```

A job that may make more than one call adds `calls`, the most it may make.

`source` is `run_step`, `run_fallback`, `wake_triage`, `moderation_shadow`, `actor_reply_shadow`,
`scene_reference` (a crowded turn's reference decision, reserved apart; unreserved
usage refused), `reply_judge` (a reply's judge, settled with its step) or `personal_details`/`private_character`/`private_referee`/`character_choice`/`background`/`embedding`/`media` (`actorId`, `sessionId`, `runId` `null`). The hook answers
2xx `{ "admit": true }` or `{ "admit": false, "reason": "subscription_lapsed" }` (1 to 64 of
`a-z0-9_`). Anything else, or none within 2 s, refuses.

## World modes

| Mode         | Refused                                                                  |
| ------------ | ------------------------------------------------------------------------ |
| `active`     | Nothing                                                                  |
| `restricted` | Every model and tool call                                                |
| `read_only`  | Every world command and Influence, and every new turn (Talk or a wake)   |
| `paused`     | Everything `read_only` refuses, plus every model and tool call           |

`POST /v1/runtime/world-mode` sets a space's mode:

```json
{ "version": 1, "tenantId": "…", "worldId": "…", "timelineId": "…", "spaceId": "…",
  "mode": "restricted", "reason": "subscription_lapsed" }
```

It echoes `{ "mode", "reason" }`. The reason is 1 to 64 of `a-z0-9_`, or `null`; `active` must have
`null`. Every observer sees it. A mode holds in its space and [private worlds](private-worlds.md#the-operators-limits). It needs `runtime:world-operate` plus the query's grant and
ceiling, and is audited as `world-mode`.

- Refused calls show as [admission](#admission-before-spend) refusals.
- Talk answers `409 world_mode_refused`. A wake is held and runs once the space allows it.
- A world command or Influence answers
  `409 { "error": "world_mode_refused", "mode": "read_only", "reason": "maintenance" }`.
- An accepted turn finishes, though `paused` refuses its next call.
- Reads, purchases, refunds, offers and clock controls are never refused.

A mode writes no journal event and never moves the [clock](../world-and-play.md#time). Pausing the clock needs
`runtime:world-clock` ([world commands](runtime-world-commands.md#authority-and-readiness)).
`POST /v1/runtime/world-status` carries `"mode": { "mode", "reason" }` while not `active`.

## Purchase grants

After checkout, the developer's server reports the purchase; the engine grants the item once per
purchase id. `POST /v1/runtime/purchases`:

```json
{ "version": 1, "tenantId": "…", "worldId": "…", "timelineId": "…", "spaceId": "…",
  "action": "grant", "purchaseId": "cs_test_1", "principalId": "<player>",
  "objectId": "fixture.household-food", "resourceKind": "food", "quantity": 2 }
```

It answers `200`
`{ "purchaseId": "cs_test_1", "action": "grant", "commandId": "purchase:cs_test_1", "status": "committed", "revision": "…", "quantity": 2 }`.

- **Item:** 1 to 1,000,000 `food` or `water` into the existing holder `objectId`, under a transfer
  target's checks; never an attribute or know-how. `principalId` is journaled but not shown.
- **Once:** command ID `purchase:<purchaseId>`. A repeat returns the stored receipt; a different
  request with the same id is `409 command_id_reused`. Ids are 1 to 128 of `A-Za-z0-9._:-`, unique
  per tenant. A refused grant answers `409` `"status": "rejected"` and stays refused.
- **Cause:** journals `resource.purchase-granted@1` `{purchaseId, principalId, objectId, kind,
  quantity}`, a checked increase cause ([kernel ecology](../../packages/kernel/docs/ecology.md)); Why
  shows `"cause": "purchase"`.
- **Refund:** `"action": "refund"` with the grant's fields journals `resource.purchase-refunded@1`
  under `purchase-refund:<purchaseId>`, once. It removes what is left of the grant, never below zero.
  Without a matching grant: `409 purchase_not_granted`. Why shows `"cause": "refund"`.
- **Authority:** `runtime:world-purchase`, else `403` before anything is disclosed.
  `POST /v1/runtime/commands` refuses both types (`400 invalid_world_command`).

## Offers

`POST /v1/runtime/offers` sets one in-world offer of a space, or withdraws it with `"offer": null`:

```json
{ "version": 1, "tenantId": "…", "worldId": "…", "timelineId": "…", "spaceId": "…",
  "offerId": "lantern",
  "offer": { "actorId": "fixture.keeper", "title": "Lantern upgrade",
    "text": "A brighter lantern for the hall.",
    "checkoutUrl": "https://shop.example/checkout?item=lantern" } }
```

It answers `{ "offers": [...] }`, the live offers in `offerId` order.

| Field | Rule |
| --- | --- |
| `offerId` | 1 to 128 of `A-Za-z0-9._:-` |
| `actorId` | The presenting actor; an actor the space lacks is never shown |
| `title`, `text` | Plain text, 1 to 80 and at most 280 characters |
| `checkoutUrl` | `https` to a public host name, or `null` |

A space holds at most 100 offer ids, withdrawn ones included. It needs `runtime:world-purchase` plus
the query's grant and ceiling; audit subject `world-offer`.

- `POST /v1/runtime/conversations/offers` (`{ …scope, "sessionId" }`, by the participant) lists the
  actor's live offers with `chosen`, and records `offer_shown` on first showing.
- `POST /v1/runtime/conversations/offers/choose` (`{ …scope, "sessionId", "offerId" }`) records
  `offer_chosen` once and answers `{ "offer", "eventId" }`; an offer not shown is
  `409 offer_not_available`.
- `offerCheckoutHref` adds `clockgrove_choice=<eventId>` to `checkoutUrl`. The engine never calls it.

## Not telemetry

Usage events are the billing record. OpenTelemetry data may be sampled or dropped, and the usage
path never reads it.

## Retention

Event rows, webhook rows, budgets, tallies, hooks, offers and presentations are kept for the world's
life (`db/retention.json`). Reservations go when captured. Modes are one row per space.
