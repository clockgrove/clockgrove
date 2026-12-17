# Private games

A host can run several single-player games from the same [genesis](genesis.md). Each start gives
one guest a private copy. Taking a hammer in one game leaves it in place for the other visitor.
Only the host needs the full world state. Send each player the answers from their own session.

## Declare a game

Use the state from a successful `seedGenesis`, the parsed [visitor policy](../../world-pack-sdk/docs/visitors.md)
and the validated spaces of that same pack. Supply the scoring and winning rules alongside them.
The example assumes the lighthouse route from the visitor fixture.

```ts
import { createPrivateGameWorld } from "@clockgrove/simulator";

const issuer = {
  issue: () => ({ gameId: crypto.randomUUID(), guestId: crypto.randomUUID() }),
};
const world = createPrivateGameWorld(
  {
    state: seeded.value.bundle.state,
    policy: { ...visitorPolicy, spaceDefinitions: validated.value.spaces },
    points: [
      { id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } },
      { id: "light", when: { kind: "moved", spaceId: "beacon.tower" } },
    ],
    win: { points: ["charts", "light"] },
  },
  issuer,
);
const game = world.start(issuer);
const first = game.read();
game.act({ kind: "move", exit: "north" });
const finish = game.act({ kind: "move", exit: "up" }); // score 2, outcome "won"
const reasons = game.why();
game.undo(); // back in the gallery with one point
const snapshot = game.snapshot();
const replayed = world.replay(snapshot.journal);
game.startOver(); // back in the hall with zero points
```

The host chooses the issuer when it creates the world. Keep that object private. Starting requires
the same object and calls its `issue` method for fresh game and guest ids. A guest needs no account.
Keep the session handle with its owner. The game id identifies a playthrough and grants no access.

## Award points and explain the score

Give each point a distinct, nonempty id and specify the event that earns it. For a move, match the
destination. For pickup or drop, match the object. For use, match the verb and target. The
winning rule can name a single event in the same form or require a nonempty list of declared
point ids. For example, `win: { kind: "moved", spaceId: "beacon.tower" }` ends play on entry
to the tower regardless of score.

Each matching point adds one to the score and records a separate journal entry. Returning to the
gallery earns no second charts point. `why()` explains each active point with its id, the event
that earned it and that event's one-based journal position. Undoing the move that earned a point
makes it available again. Earning it again cites the new move.

## Turns and history

An accepted action takes one turn. Reading, asking why, waiting and refused actions take none.
The winning answer carries `outcome: "won"`. Further actions are refused until undo or start over.
The simulator allows up to 256 active turns per game, matching the [scenario](scenarios.md) step
limit. Undo or start over frees capacity.

`undo()` reverses the latest active action, including its points and any win. `startOver()` returns
the same guest and game id to turn zero. Undo cannot cross a start over. Both controls append to
the journal, even at turn zero. The host retains the entire journal for the session's lifetime.
Replaying it against the same world reproduces the full snapshot, including superseded history.
In the example, the journal starts with the guest at position 1. The two moves at positions
2 and 4 cause point entries at 3 and 5. After undo at 6, `why()` returns just the charts
point with `cause: 2` and `event: { kind: "moved", spaceId: "beacon.gallery" }`.

## Check winnability

Run `clockgrove pack winnability --pack <dir>` on a source pack with a
[visitor policy](../../world-pack-sdk/docs/visitors.md). Place `game.json` beside
`manifest.json` with the private game rules. Supply `win` as an event or
a list of required point IDs under `points`. The top-level `points` array is optional for an
event win. For example, to require both lighthouse visits, use this file.

```json
{
  "points": [
    { "id": "charts", "when": { "kind": "moved", "spaceId": "beacon.gallery" } },
    { "id": "light", "when": { "kind": "moved", "spaceId": "beacon.tower" } }
  ],
  "win": { "points": ["charts", "light"] }
}
```

The check seeds the pack and explores accepted moves, pickups, drops and uses from visitor
entry without calling a model. A win ends play. Every declared point must be attainable on
some play before or at victory, including optional points. Every reachable position must
allow a win within the [turn limit](#turns-and-history) on every arrival. A detour or
repeated cycle can leave too few turns to win even when the space, world state, possessions,
earned points and outcome are unchanged. Undo and restart are outside the check.

On success (exit 0), pass each action in `result.walkthrough` to `act` in order. If the
only available actions are to go north to the gallery and then up to the tower, the
command returns this shortest solution.

```json
{ "walkthrough": [{ "kind": "move", "exit": "north" }, { "kind": "move", "exit": "up" }] }
```

A failed proof exits 1. Use `refusal.code` to interpret the evidence.

- `UNREACHABLE_GOAL` identifies the entry in `result.spaceId`, with `step: "start"` and
  `route: []`. Each missing goal in `goals` gives its `id` and `when` event. A direct
  winning event has ID `win`. If required points are individually reachable but cannot be
  combined, the list contains the whole required set.
- `TRAPPED` gives the `spaceId` of a position where victory has become impossible, the
  `step` that led there and the `route` of actions from entry. The `goals` array is empty.
- `INVALID_GAME` indicates invalid game rules.
- `MISSING_VISITOR_POLICY` indicates that the pack has no visitor policy.

## Play by sound and touch

Use the pack's [visitor senses](../../kernel/docs/visitor-senses.md) with the same game session.
Send `{ kind: "listen" }` or `{ kind: "touch" }` to discover local objects. The answer's
`found` list gives each new name and public handle. Use those handles in inventory actions.
To light a carried or loose lamp, send `{ kind: "light", target: "Lamp" }`. Use
`extinguish` with the same target to put it out. Successful sense actions take a turn.
Keep canonical object ids in host rules and snapshots private.

With standing sounds, `sounds` lists the descriptions audible now. A turn that stops
or restores a sound includes `changes`. Call `whySounds()` for all active changes.
Each identifies the causing act by kind and journal position (`cause`) and the guest's
hearing by its own `position`. A point with
`when: { kind: "sound-stopped", soundId: "hum" }` cites that hearing in `why()`.
Use `sound-returned` for its return. A point can also match a sense action such as
`{ kind: "sensed", sense: "listen" }`. Undo restores the previous turn's light,
discoveries, passage memory and explanations.

## Private actions and senses

Use the public object handles from `look.entities`, `found` or `inventory`. The game
resolves operands against the visitor's current room and possessions before applying the
[kernel's sensory rules](../../kernel/docs/visitor-senses.md).

- Take with `{ kind: "pickup", objectId }`, drop with `{ kind: "drop", objectId }` and
  put a held object in an open container with `{ kind: "put", objectId, containerId }`.
- `{ kind: "listen" }` and `{ kind: "touch" }` return newly discovered handles and names
  in `found`. That list stays with the turn. Each answer includes audible standing sounds in `sounds`.
- `{ kind: "light", target }` and `{ kind: "extinguish", target }` take a public handle or
  name. A carried flame moves with its owner. In darkness the visitor remembers traversed passages.

The new actions use their action shape as the scoring fact. Match the supplied public
operands exactly. Undo and start over restore sensory state alongside inventory and points.

To continue after a host restart, call `world.resume(issuer, snapshot.journal)` with the
trusted issuer and the owner's stored journal. This validates the same facts as `replay`
and returns a playable session with the original identities. Authorize the owner before
restoring. A self-consistent journal does not authenticate its sender.
