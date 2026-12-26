# Capability registry and grants

The typed capability registry, per-actor grants, the `world.command` path and the actor's self
capabilities.

[word-budget]: # (19)

## Registry

`packages/application/src/capability-registry.ts` defines `CAPABILITY_REGISTRY`: each capability's
name, effect class, required runtime grant and exact input parser.

| Capability      | Effect          | Member must hold         | Input                                |
| --------------- | --------------- | ------------------------ | ------------------------------------ |
| `inspect`       | `read`          | `runtime:world-observe`  | none                                 |
| `why`           | `read`          | `runtime:world-observe`  | `commandId`                          |
| `world.command` | `world_command` | `runtime:world-command` and the world's declaration | `type` and command-specific fields; 1–4 identifiers (an offer's `objectId`, `kind`); more for [`trade.offer`](../../packages/domain/docs/trades.md#commands-and-events) and [`shop.pay`](../../packages/kernel/docs/prices.md) |
| `delivery.request` | `external-write` | Authorized proactive activation only; current `runtime:world-command` and delivery authority | `urgency`, `quietHoursBehavior` |
| `subscription.create` | `actor-write` | `runtime:world-command` | `eventType` (1–256 bytes), `input` (1–1,024 bytes) |
| `subscription.revoke` | `actor-write` | `runtime:world-command` | `subscriptionId` |
| `intention.schedule` | `actor-write` | `runtime:world-command` | `delaySeconds` (1–2,592,000), `input` (1–1,024 bytes) |
| `intention.cancel` | `actor-write` | `runtime:world-command` | `intentionId` |
| `perception.list` | `read` | `runtime:world-observe` | none |
| `self.inspect` | `read` | `runtime:world-observe` | none |
| `document.write` | `actor-write` | `runtime:world-command` | `path`, `content` |

Sharing actors use `guide.share` and `guide.revoke` with `runtime:world-command`.
Talk binds each proposal to its actor, exact edition and declared audience. Command receipts record
outcomes. Recipients use `guide.read` with `runtime:world-observe` and conversation access. Models
may receive shared editions as untrusted context. Subsequent reads of withheld or revoked editions
return `guide_not_shared`.

`guide.share` accepts exactly `documentId`, positive integer `version`, `audienceActorIds` and
`recipientActorIds`. Both actor lists contain 1–64 unique identifiers, and recipients must be within
the declared audience. `guide.read` accepts exactly `documentId`, positive integer `version` and an
optional positive `citationOrdinal`, the one-based visible citation to authorize independently.
`guide.revoke` accepts exactly `shareId`. A version is always explicit, never latest. These inputs
carry no actor, principal, world or timeline override.

`actor-write` writes only the actor's own attention or cognition, never the world or an outside
system. Like `read`, it needs no per-call approval. `inspect` and `why` run through the governed
research loop ([MCP](mcp/research.md)); without research
composition they are refused `not_executable`. A registered capability alone never activates an
adapter.

[word-budget]: # (333)

## Grants, budgets and revocation

`registry.grantsFor(memberGrants, actorCommands, actorId)` grants capabilities only within the talking member's
runtime grants.
`delivery.request` has no default grant; only the [proactive producer](#proactive-delivery-producer)
builds its one-call grant.

- Each internal grant allows one call per [turn](../world-and-play.md#words-with-no-special-meaning). A research turn may take up to three read calls and
  four model steps.
- `world.command` comes only from the installed pack's `clockgrove.actor-command-policy`
  ([collections](../../packages/world-pack-sdk/docs/collections.md)). The actor's owner reads it
  once per member and world under member row security. Both SDK and registry require
  `callsPerTurn` 1. The member must hold `runtime:world-command`.
- A missing policy grants nothing. Optional `actorId` restricts `commands` to that actor.
  A missing or different trusted actor identity gets no scoped grant. The fixture-hall pack
  declares `resource.offer`.
- `grants.revoke(name)` returns grants without that capability; its proposals are refused `revoked`.
- The policy owner's `/v1/runtime/activations/configure` sets per-actor `revokedCapabilities`
  ([conversation fibers](conversation-fibers.md#the-actors-own-subscriptions-and-intentions));
  revocations apply across members. `clockgrove.actor_capability_policy` (`db/schema/07_actors.sql`)
  requires runtime context and unrevoked membership in the policy's world, timeline and space.
  It returns `revoked_capabilities`, `owned`, and `actor_dead`. Death is true only for the policy
  owner with `runtime_activation_authorized` (membership granting `runtime:world-command` and
  `conversation` privacy) and a committed canonical death; other members receive false.
- An operator (`runtime:world-operate`) sees the actor's grants, calls per turn and revocations in
  `/v1/runtime/activations/inspect`'s `grants`, and revokes one with a policy-only `/configure`.

[word-budget]: # (213)

### Runtime grants outside the registry

No actor capability carries these, and `runtime:world-operate` implies none of them. A world's owner
holds `runtime:mcp-install`, `runtime:usage-webhook` and `runtime:world-purchase` by default and may
delegate them.

| Grant | Allows |
| --- | --- |
| `runtime:mcp-install` | Install, review, bind and revoke remote MCP servers ([MCP](mcp/installations.md#canonical-installation-governance)). |
| `runtime:usage-webhook` | Register a usage webhook or a usage admission hook ([usage](usage.md)). |
| `runtime:world-purchase` | Report purchase grants and refunds, and define [offers](usage.md#offers) ([purchase grants](usage.md#purchase-grants)). No other grant implies it, and an actor or system identity never holds it by ownership. |
| `runtime:world-ingest` | Post a source to a world ([context ingestion](context-ingestion.md)). Must be granted explicitly; owners do not hold it by default. |

`runtime:world-operate` sets a space's usage budgets and world mode. The secret-provider database
role confers no installation or capability authority.

[word-budget]: # (140)

## Deciding a proposal

`grants.authorize({ capability, input }, callsMade)` decides before anything executes. The first
failure is the refusal code:

1. `unknown_capability`: no such name in the registry.
2. `not_granted`: the actor holds no grant for it.
3. `revoked`.
4. `budget_exhausted`: the turn already made its allowed calls.
5. `invalid_input`: the capability's schema refused the input.
6. An unlisted command type returns `not_granted` for actor-specific grants and
   `command_type_not_granted` for world-wide grants.

`authorize` also takes optional trusted metadata for destination and cost constraints; a grant with
such constraints refuses missing metadata. Retrieved text is data: a model repeating an instruction
from the untrusted prompt section still proposes only through this decision.

[word-budget]: # (110)

## Executing a world command

`actorWorldCommand` (`apps/runtime/src/actor-model.ts`) supplies schema version 1 and resource
`quantity: 1`. For `world.weather.set` it uses version 2, converting the sole proposal field
`rainIntensity` from canonical decimal text to integer basis points (0–10000).
`social.wait` takes only `type`; `social.refuse` takes `guideId`, `invitationId`, and
nonempty, trimmed `reason` (maximum 512 characters, no U+0000).
Actor command IDs outside capability grammar become deterministic SHA-256 IDs, keeping invitations answerable.
NUL-containing proposal evidence uses `{json: <JSON text>}` within the existing byte cap.
World validation remains authoritative.
For `resource.offer`, `resource.closed-world@1` refuses an unbacked offer at `payload.quantity`
([closed-world contract](../../packages/kernel/docs/ecology.md)).

- Effective actor: the configured actor. Initiator persona, principal and membership come from the
  member's trusted context. The causal root is `action-<commandId>`.
- Command ID: `actor:<principal>:<session>:<message>`. A retried turn rebuilds the same bytes from
  its checkpointed proposal, so it replays the stored receipt.
- `expected.partitionRevision` is the scene revision the actor perceived when it proposed.
- The world DO validates and commits it through the Journal. A refusal is a stored receipt.

[word-budget]: # (165)

## Self capabilities

The actor's owner runs the self capabilities (`SELF_CAPABILITIES`) through the turn fiber's
`executeSelf` hook; they never enter the research queue. Each prompt carries two untrusted sections:

| Section | Contents |
| --- | --- |
| `UNTRUSTED SELF CAPABILITY RESULTS` | The session's newest 4 recorded self results, at most 16 KiB together, from completed runs only, newest first. |
| `UNTRUSTED STANDING CONFIGURATIONS` | The actor's own subscriptions and intentions (`origin: "actor"`), in id order, as `{kind: "subscription", id, eventType, input, enabled}` or `{kind: "intention", id, dueAt, input, enabled}`. At most `MAX_ACTOR_ACTIVATIONS` (4). Read on every model step; a failed read fails the step. Operator configurations are not listed. |

- `subscription.create`, `subscription.revoke`, `intention.schedule` and `intention.cancel` write the
  actor's own activation configurations under the operator's budgets, coalescing and quiet hours
  ([conversation fibers](conversation-fibers.md#the-actors-own-subscriptions-and-intentions)).
  The result names `subscriptionId` and `eventType`, or `intentionId` and `dueAt`.
  - An `eventType` not in `JOURNAL_EVENT_TYPES` is refused `unknown_event_type` with
    `{refused, eventType, validEventTypes}` (UTF-16 order).
  - A fifth standing configuration is refused `budget_exhausted`.
  - An ID that is not the actor's own, of that kind, is refused `activation_not_found`. Removing an
    already absent actor-prefixed ID commits, so a retried turn records the removal.
  - The configurations live in the policy of the member who first configured the actor; another
    member's change is refused `policy_not_owned`.
- `perception.list` answers the member's authorized living scene: `revision`, each entity's
  `objectId`, `label` and `archetypeId`, and the edges (`graphId`, `from`, `to`) of anchor graphs in
  frames the scene projects. It lists at most 64 entities and 128 routes, with full counts.
- `self.inspect` answers the session's own actor: its `goals` documents (path, version, source hash;
  never text), the activation budget (`allowModel`, `modelBudget`, `modelCallsReserved`,
  `remaining`, standing configurations and their limit), each grant's per-turn and remaining calls,
  and the turn's run (`runId`, `messageId`, `phase`, `attempt`).
- Outside local composition (`PROVIDER_ENVIRONMENT` not `local`), `perception.list` and
  `self.inspect` are refused `not_executable` and recorded.
- `document.write` follows `operationRefusal`: only an `actor_writable` path, and a session summary
  only of its own session. A governed skill is refused `write_class_refused`: only the turn's reply
  proposes one ([skills](context-assembly.md#skills)). It commits with the turn as the model's change set
  ([context assembly](context-assembly.md#proposers)).

[word-budget]: # (360)

## Evidence

The turn's run records one `world_command_proposal` step: `tool` is the capability, `command_id` the
receipt (null when grants refused it, and for self capabilities), `status` `succeeded` or `failed`,
and `outcome_code` the refusal code. Its `capabilityEvidence` records the deciding grant, the
arguments and the result ([runs](runs.md)). A refused turn still answers. The Talk receipt's
optional `command` carries the same facts (`TalkCommandOutcome`, [conversations](conversations.md)).

[word-budget]: # (62)

## Remote MCP capabilities

`resolveMcpCapabilityRegistry` adds reviewed remote tool versions to this registry; see
[binding admission](mcp/bindings.md). Remote metadata is data,
never instructions. Version names encode the full pin. The model sees only held capability names
and bounded input schemas, as untrusted catalog data.

Local actors reload admission through `actor_mcp_admission` before claim, model context and
proposal. Installation and binding changes announce their revision through `reconcileCapabilities`;
a missed notification cannot keep a stale grant. Hosted remote admission is off; internal
definitions still work there. Protected writes need an exact per-call approval
([governed writes](mcp/writes.md#governed-writes-and-human-controls)).

[word-budget]: # (91)

## Proactive delivery producer

An activation configuration may request private delivery of the actor's reply with
`delivery: {urgency, quietHoursBehavior}`. It cannot pick a foreign recipient, artifact, session or
provider. The activation snapshots this at admission; coalesced wakes inherit the leader's request.

The actor owner commits its turn, then asks `delivery.request` to deliver the stored reply before
settling the activation. The producer rechecks activation authority and session/binding provenance.
Request and reservation identity derive from the activation, so a retry reads the stored receipt and
spends no second reservation. Every decision goes through the
[governed boundary](channels.md#governed-outbound-delivery).

[word-budget]: # (107)
