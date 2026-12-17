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
