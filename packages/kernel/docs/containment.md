# Containment and resource conservation

`executeWorldKernel` accepts `ContainmentKernelInput` beside world input. The shared
`CommandEnvelope` validation (attribution, target, policy, pack, random state, id seed) applies.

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
`object.gift-accepted@1` refuses other routes at `payload.toObjectId`. Only the declared process principal can give along that route. Both holders must be uncontained in the authorized space. Ownership stays unchanged. Stock, lifecycle, batch and capacity checks also apply.

Revision and version refusals:

- Missing revision: `invalid-input` at `command.expected.partitionRevision`.
- Stale revision, including a retry after success: `revision-conflict` at that path.
- Other payload versions: `unknown-command-version` at `command.payload.schemaVersion`; unknown
  types at `command.type`.
- Malformed payloads: `invalid-input` at `payload` or `payload.<field>[.<nested>]`.

## Objects and containers

- Object and archetype ids are non-empty strings of at most 512 UTF-16 units, without outer
  whitespace.
- Pose is the catalog's versioned 2D or 3D bigint fixed-point pose in a declared frame.
- `object.create` needs a pinned archetype in the pack, a new id, a supported space/frame binding
  and fewer than 128 existing entities. Resources must be absent or zero. It cannot create Needs,
  selected actions, schedules or an explicit `locationId`.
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

## Visitor possession

`decideVisitorMobility` takes the installed visitor map, a single timeline's physical state and
possessions, the authenticated persona's room, roles and local peers, and a mobility action.
The caller checks the expected revision and grant under lock. For a crossing the caller first
resolves the exit with `decideVisitorAction` and supplies the installed destination frame.

Pickup and removal from an open container create a possession. Drop releases it, placement
replaces it with a physical parent, and giving changes the holder. Only a present peer or a
local active character with authored acceptance can receive a gift. Visitors have no physical
entity. Only roots have holders, and `visitorInventory` lists those roots by object ID.
Pass the same possessions to `lookAsVisitor` to exclude held and nested objects from the room.

Each local action requires both its world permission and `moveWithinSpace`. A crossing requires
`crossSpace`. Both rooms, roles, persona, archetypes and individual objects can restrict those
permissions. Unlisted archetypes are anchored. Moving a container checks all descendants.
A crossing places the entire inventory at the destination frame origin or changes nothing.
Possession preserves ownership and grants no object use.

Both outcomes include affected object IDs and applicable policy versions for journal evidence.
Only success supplies replacement projections. The caller commits these with the anchor and
revision as one attributed change. Replay uses recorded placements and decisions. The kernel
schedules no work and advances neither time nor revision.

## Shelters and location

- `object.create` may add Shelter (`{rainProtection}` in basis points, optional fixed-point
  `coverRadius`) and the object's own `weatherProtection` (`{rainProtection}`, which never makes
  it a shelter).
- An object is under a shelter at the shelter's exact coordinates, or within `coverRadius`
  (Euclidean, same space and frame) when declared. A walker stays under a cover until its path
  crosses the cover's boundary (the "Crossing a cover" rule in
  [spatial movement](spatial-movement.md#world-time-a-move-passes)).
- An object in rain gets the larger of its own and its shelter's protection.
- Creating a shelter first integrates needs, wellbeing and growth of the active objects it covers
  under their old protection, then locates them in it.
- Retiring a shelter evicts every active object whose `locationId` names it. Each is integrated
  through the retirement time under the old protection, then journals `location.changed` (to
  another matching shelter, or null) with the command id as `planId`, all before
  `object.retired`.
- Containment operations never change `locationId`.

## Resources

- Quantity is a positive safe integer. Zero, negative, fractional, `-0`, bigint and oversized
  values are refused.
- Kinds are `food` and `water`, and must match each holder's Resource.
- Consume subtracts from an active holder with enough quantity. Exhaustion keeps the zero-quantity
  holder.
- Transfer moves equal units between distinct compatible active holders, atomically.
- `consumerId` (the eater) must name an object. A command-named eater is evidence of consumption
  only: no `needs.relieved`, and the eater need not be at the holder. An actor eating on arrival
  emits both events.

Conservation: for each kind, `after - before` must equal journaled additions (plant yield, weather
collection, boundary imports, purchase grants) minus removals (consume, retire, spoilage,
evaporation, boundary exports, purchase refunds). Transfers balance each holder separately. Each
command type may emit only its authorised event types, so no command can mint or destroy through
another's resource event.

## Preconditions

All are `precondition-failed`, version 1.

| Check | Paths and conditions |
| --- | --- |
| `containment.fixture-and-references@1` | `continuation` (unsupported); `state.entities` (create budget); `payload.object.objectId` (duplicate); `payload.object.archetypeId` (unpinned); `payload.object.spatial.locationId`; `payload.object.spatial.pose` (invalid binding); `payload.object.containment.containerId` (absent, inactive, non-container or full parent); `payload.object.spatial.spaceId` (parent-space mismatch); `payload.<reference-field>` (unknown, dead or retired participant) |
| `containment.operation@1` | `payload.objectId` (retiring a Needs actor or non-empty object, missing Containment, put of a contained object); `payload.containerId` / `payload.fromContainerId` (wrong source); `payload.containerId` / `payload.toContainerId` (incompatible destination, capacity, self or cycle) |
| `resource.closed-world@1` | `payload.quantity` for every offer; `payload.object.resource.quantity` for positive creation |
| `resource.consumer@1` | `payload.consumerId` when a command attributed to a world object (`attribution.effectiveActorId`) names another object as eater; an authority outside the world may name any object |
| `resource.available-and-bounded@1` | `payload.kind` (holder-kind mismatch); `payload.quantity` (shortage or overflow); `payload.toObjectId` (self-transfer) |

## Invariants

These run after every command, including `world.advance` and `world.weather.set`. Failures are
`invariant-violated`; a throwing check is `check-error`.

| Invariant | Path |
| --- | --- |
| `containment.structure@1` | `state.entities[i].spaceId` (missing or mismatched space); `.containment.capacity` (invalid or exceeded); `.containment.containerId` (unknown, inactive or non-container parent, or cycle) |
| `object.immutable-scope@1` | `state.tenantId`, `.worldId`, `.timelineId`, `.partitionId` (changed scope); `state.entities` (removed identity; a dead actor may leave only into `lifecycle.lineage`, or out of state while that lineage is at its 1,024 bound); `state.entities[i].<scope-field>` (per-object scope) |
| `object.lifecycle@1` | `state.entities[i]` (terminal object changed); `.lifecycle.status` (terminal container with active contents); `.resource.quantity` (retirement without disposition) |
| `resource.closed-world@1` | `events[i].type` for offered, appeared or positive-inventory created events |
| `resource.quantity-conservation@1` | `state.entities[i].resource.quantity` (invalid kind or quantity); `state.resources.food`, `state.resources.water` (unrecorded total change) |
| `resource.event-authority.<command-type>@1` (`@2` for `object.retire` and `object.create`) | `events[i].type` outside the command's authorised set; `object.retire` and `object.create` also allow location reconciliation with its integrations |

Scope lives only on the partition envelope; objects inherit it. No command accepts tenant, world,
timeline or partition fields.

Portals (`portal.open`, `portal.close`, `portal.use`) are specified in
[spatial movement](spatial-movement.md#portals-graph-3). They never change containment, resources,
physical space or `locationId`.

## Finite boundary trips

`boundary.exchange` payload (version 1): `{schemaVersion: 1, boundaryId, actorId, objectId, kind,
direction, quantity}`, where `direction` is `import` or `export`. The world must declare the
boundary and the eligible actor, with finite supply and absorption quotas (see
[domain ecology](../../domain/docs/ecology.md#declared-boundary-exchanges)).

- One accepted command journals `boundary.departed`, `resource.boundary-exchanged` and
  `boundary.returned`, in that order. The exchange carries `{boundaryId, boundaryName, actorId,
  objectId, kind, direction, quantity}`; the travel markers carry `{boundaryId, actorId}`.
- The trip is atomic and returns to the same location, so no scheduler sees the actor off the map.
- The actor must be active and equal the effective attribution. The holder must be the actor or
  in its inventory.
- An import is a checked addition and an export a checked removal in conservation. Quota
  exhaustion refuses the command.
- Replay reproduces quantities and remaining quotas.
- A boundary declaration grants no application permission and adds no external service.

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
