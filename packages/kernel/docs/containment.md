# Containment and resource conservation

`executeWorldKernel` accepts `ContainmentKernelInput` beside world input. The shared
`CommandEnvelope` validation (attribution, target, policy, pack, random state, id seed) applies.

[word-budget]: # (24)

## Commands

All payloads are `schemaVersion: 1` with closed fields and `expectedRevision: required`. Owner is
`clockgrove.containment` for object and containment commands, `clockgrove.resource` for resource
commands. Events are version 1, carry sealed attribution and deterministic ids, and each advances
the revision once.

| Command | Payload beyond `schemaVersion` | Event |
| --- | --- | --- |
| `object.create` | `object: {objectId, archetypeId, spatial: {spaceId, pose}, containment?, resource?, shelter?}` | `object.created {object, quantityAdded}`; `quantityAdded` is 0; Lifecycle is active |
| `object.retire` | `objectId, disposition: "discard"` | `object.retired {objectId, disposition, kind, quantityRemoved}`; `kind` is null for non-resource objects |
| `containment.put` | `objectId, containerId` | `containment.put {objectId, containerId}` |
| `containment.remove` | `objectId, containerId` | `containment.removed {objectId, containerId}` |
| `containment.transfer` | `objectId, fromContainerId, toContainerId` | `containment.transferred {...same}` |
| `resource.offer` | `objectId, kind, quantity` | Always refused: unbacked creation is forbidden |
| `resource.consume` | `objectId, kind, quantity, consumerId?` | `resource.consumed {...same}` |
| `resource.transfer` | `fromObjectId, toObjectId, kind, quantity` | `resource.transferred {...same}` |

A gift uses `object.give` with the transfer fields, authorized `spaceId` and quantity 1. It emits
`resource.transferred` only for a donor, recipient and kind declared together by a world process.
`object.gift-accepted@1` refuses other routes at `payload.toObjectId`. Only its principal may give. Both holders must be uncontained in the authorized space. Ownership, stock, lifecycle, batch and capacity rules hold.

Revision and version refusals:

- Missing revision: `invalid-input` at `command.expected.partitionRevision`.
- Stale revision, including a retry after success: `revision-conflict` at that path.
- Other payload versions: `unknown-command-version` at `command.payload.schemaVersion`; unknown
  types at `command.type`.
- Malformed payloads: `invalid-input` at `payload` or `payload.<field>[.<nested>]`.

[word-budget]: # (263)

## Objects and containers

- Object and archetype ids are non-empty strings of at most 512 UTF-16 units, without outer
  whitespace.
- Pose is the catalog's versioned 2D or 3D bigint fixed-point pose in a declared frame.
- `object.create` needs a pinned archetype in the pack, a new id, a supported space/frame binding
  and a non-full world. Resources must be absent or zero. It cannot create Needs, selected
  actions, schedules or an explicit `locationId`.
- A world holds `WORLD_MAX_THINGS` (12,800) things, pending births included.
- `object.retire` needs an active, empty object that is not a Needs actor. It marks the object
  retired, discards its whole quantity and leaves a zero-quantity Resource. Identity is never
  deleted.
- Capacity counts immediate children; a nested container counts as one.
- A put needs an uncontained object. Remove and transfer need the exact current parent.
- The destination must be an active container in the same space, with spare capacity, and not the
  object itself or a descendant. No operation changes physical space.
- Persona inventory is an ordinary container kind.
- Dead or retired participants cannot take part in any command. Terminal objects cannot contain
  active children.

[word-budget]: # (194)

## Visitor possession

`decideVisitorMobility` checks [inherited policy](../../world-pack-sdk/docs/visitor-policy/mobility.md) for both installed space ancestries, carried descendants and target containers.
Only inventory roots have holders. The caller commits possessions, physical state and anchor together.
Crossings clear ended routes and refuse active ones or invalid references.

[word-budget]: # (42)

## Shelters and location

- `object.create` may add Shelter (`{rainProtection}` in basis points, optional fixed-point
  `coverRadius`) and the object's own `weatherProtection` (`{rainProtection}`, which never makes
  it a shelter).
- An object is under a shelter at the shelter's exact coordinates, or within `coverRadius`
  (Euclidean, same space and frame) when declared. A walker stays under a cover until its path
  crosses its boundary ([spatial movement](spatial-movement.md#world-time-a-move-passes)).
- An object in rain gets the larger of its own and its shelter's protection.
- Creating a shelter first integrates needs, wellbeing and growth of the active objects it covers
  under their old protection, then locates them in it.
- Retiring a shelter evicts every active object whose `locationId` names it. Each is integrated
  through the retirement [time](../../../docs/world-and-play.md#time) under the old protection, then journals `location.changed` (to
  another matching shelter, or null) with the command id as `planId`, all before
  `object.retired`.
- Containment operations never change `locationId`.

[word-budget]: # (151)

## Resources

- Quantity is a positive safe integer. Zero, negative, fractional, `-0`, bigint and oversized
  values are refused.
- Kinds are `food`, `water` or [declared](../../domain/docs/amounts.md), matching each holder's Resource.
- Consume subtracts from an active holder with enough quantity. Exhaustion keeps the zero-quantity
  holder.
- Transfer moves equal units between distinct compatible active holders, atomically.
- `consumerId` (the eater) must name an object. A command-named eater is only evidence: no
  `needs.relieved`, and the eater need not be at the holder. An actor eating on arrival
  emits both events.

Conservation: for each kind, `after - before` must equal journaled additions (plant yield, weather
collection, boundary imports, purchase grants) minus removals (consume, retire, spoilage,
evaporation, boundary exports, purchase refunds). Transfers balance each holder separately. Each
command type may emit only its authorised event types, so none mints or destroys through another's.

[word-budget]: # (140)

## Preconditions

All are `precondition-failed`, version 1.

| Check | Paths and conditions |
| --- | --- |
| `world.entity-limit@1` | `state.entities` (a full world) |
| `world.actor-limit@1` | `state.entities` (a 12,801st Needs actor, pending births counted) |
| `containment.fixture-and-references@1` | `continuation` (unsupported); `payload.object.objectId` (duplicate); `payload.object.archetypeId` (unpinned); `payload.object.spatial.locationId`; `payload.object.spatial.pose` (invalid binding); `payload.object.containment.containerId` (absent, inactive, non-container or full parent); `payload.object.spatial.spaceId` (parent-space mismatch); `payload.<reference-field>` (unknown, dead or retired participant) |
| `containment.operation@1` | `payload.objectId` (retiring a Needs actor or non-empty object, missing Containment, put of a contained object); `payload.containerId` / `payload.fromContainerId` (wrong source); `payload.containerId` / `payload.toContainerId` (incompatible destination, capacity, self or cycle) |
| `resource.closed-world@1` | `payload.quantity` for every offer; `payload.object.resource.quantity` for positive creation |
| `resource.consumer@1` | `payload.consumerId` when a command attributed to a world object (`attribution.effectiveActorId`) names another object as eater; an authority outside the world may name any object |
| `resource.available-and-bounded@1` | `payload.kind` (holder-kind mismatch); `payload.quantity` (shortage or overflow); `payload.toObjectId` (self-transfer) |

[word-budget]: # (155)

## Invariants

These run after every command, `world.advance` included. Failures are `invariant-violated`; a throwing check is `check-error`.

| Invariant | Path |
| --- | --- |
| `containment.structure@1` | `state.entities[i].spaceId` (missing or mismatched space); `.containment.capacity` (invalid or exceeded); `.containment.containerId` (unknown, inactive or non-container parent, or cycle) |
| `object.immutable-scope@1` | `state.tenantId`, `.worldId`, `.timelineId`, `.partitionId` (changed scope); `state.entities` (removed identity; a dead actor may leave only into `lifecycle.lineage`, or out of state while that lineage is at its 102,400 bound); `state.entities[i].<scope-field>` (per-object scope) |
| `world.actor-bound@1` | `state.entities` (over 12,800 Needs actors) |
| `object.lifecycle@1` | `state.entities[i]` (terminal object changed); `.lifecycle.status` (terminal container with active contents); `.resource.quantity` (retirement without disposition) |
| `resource.closed-world@1` | `events[i].type` for offered, appeared or positive-inventory created events |
| `resource.quantity-conservation@1` | `state.entities[i].resource.quantity` (invalid kind or quantity); `state.resources.food`, `state.resources.water` (unrecorded total change) |
| `resource.event-authority.<command-type>@1` (`@2` for `object.retire` and `object.create`) | `events[i].type` outside the command's authorised set; `object.retire` and `object.create` also allow location reconciliation with its integrations |

Scope lives only on the partition envelope; objects inherit it. No command accepts tenant, world,
timeline or partition fields.

Portals (`portal.open`, `portal.close`, `portal.use`) are specified in
[spatial movement](spatial-movement.md#portals-graph-3). They never change containment, resources,
physical space or `locationId`.

[word-budget]: # (199)

## Finite boundary trips

`boundary.exchange` payload (version 1): `{schemaVersion: 1, boundaryId, actorId, objectId, kind,
direction, quantity, paymentObjectId?}`, where `direction` is `import` or `export`. The world must declare the
boundary and the eligible actor, with finite supply and absorption quotas (see
[domain ecology](../../domain/docs/ecology.md#declared-boundary-exchanges)).

- One accepted command journals `boundary.departed`, `resource.boundary-exchanged` and
  `boundary.returned`, in that order. The exchange carries `{boundaryId, boundaryName, actorId,
  objectId, kind, direction, quantity}`; the travel markers carry `{boundaryId, actorId}`.
- The trip is atomic and returns to the same location.
- The actor must be active and equal the effective attribution. The holder must be the actor or
  in its inventory.
- An import is a checked addition and an export a checked removal in conservation. Quota
  exhaustion refuses the command.
- A `payment` boundary's export requires `paymentObjectId` (refused elsewhere) and journals
  `resource.boundary-paid` before the return: a checked addition debiting `purseRemaining`. A
  short purse refuses the trip.
- Replay reproduces quantities, remaining quotas and purses.
- A boundary declaration grants no application permission and adds no external service.

[word-budget]: # (169)

## Purchase grants

`purchase.grant` and `purchase.refund` share the version-1 payload `{schemaVersion: 1, purchaseId,
principalId, objectId, kind, quantity}` (see
[purchase grants](../../../docs/protocols/usage.md#purchase-grants)).

- `resource.purchase-identity@1` refuses either at `commandId` unless the id is
  `purchase:<purchaseId>` or `purchase-refund:<purchaseId>`. One purchase id is one journal
  command, so it applies exactly once.
- A grant journals `resource.purchase-granted`, crediting `quantity`. The holder must exist, hold
  that kind and, if perishable, be empty (`payload.kind`, `payload.objectId`).
- A refund journals `resource.purchase-refunded`, removing the smaller of `quantity` and what the
  holder holds of that kind (0 if the holder is gone or holds another kind). It is never refused for
  lack of material.

[word-budget]: # (103)
