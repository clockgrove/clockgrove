import type { bindCave, CaveState } from "../src/cave.js";
import type { Rules } from "../src/cave-choices.js";

type Cave = ReturnType<typeof bindCave>;

// Keep the partition of items into inventories. Names and deposit attribution
// cannot affect future commands, so number holders in first-item order.
function canonical(state: CaveState) {
  const owners = new Map<string, string>();
  const locations: CaveState["locations"] = state.locations.map((slot) => {
    if (typeof slot === "string" || "room" in slot) return slot;
    if ("credit" in slot) return { credit: "solo" };
    if (!owners.has(slot.holder)) owners.set(slot.holder, String(owners.size));
    return { holder: owners.get(slot.holder)! };
  });
  return { board: { ...state, locations, visitors: [] }, holders: owners.size };
}

export function exploreShared(game: Cave, rules: Rules, home: string, hermitRoom: string) {
  const queue = new Map<string, ReturnType<typeof canonical>>();
  function visit(state: CaveState) {
    const position = canonical(state);
    const key = game.position(position.board);
    if (!queue.has(key)) queue.set(key, position);
  }

  const uses = new Map<number, Set<string>>();
  rules.items.forEach(({ id }, index) => {
    const places = new Set<string>();
    if (id === rules.decisions.hermit.forkId) places.add(hermitRoom);
    for (const guard of rules.guards)
      if ("toolId" in guard && guard.toolId === id) places.add(guard.from);
    if (places.size) uses.set(index, places);
  });
  const seed = game.initial();
  const recoveries = new Map<string, CaveState>();
  let simultaneous = 0;
  let simultaneousExchanges = 0;
  visit(seed);
  for (const { board, holders } of queue.values()) {
    if (holders > 1) simultaneous++;
    if (board.won) continue;
    // A new visitor at home can recall each item and wait for phase zero.
    // Silent trinkets cannot be required. Closing all passages is conservative:
    // replace a redundant use by a wait.
    if (holders === 0 && board.phase === 0) {
      const locations: CaveState["locations"] = board.locations.map((slot, i) =>
        seed.locations[i] === "tinker" ? "tinker" : slot,
      );
      const state: CaveState = { ...board, opened: [], locations };
      recoveries.set(game.position(state), state);
    }

    // Only the actor's place affects a turn. Overapproximate every visitor's
    // place by all rooms, including after recall. One empty inventory covers
    // arbitrarily many visitors without possessions, including new arrivals.
    const rooms = new Set([home]);
    for (const slot of board.locations)
      if (typeof slot === "object" && "room" in slot) rooms.add(slot.room);
    for (let i = 0; i <= holders; i++) {
      const actor = String(i);
      const places = new Set(rooms);
      for (const [index, destinations] of uses) {
        const slot = board.locations[index]!;
        if (typeof slot === "object" && "holder" in slot && slot.holder === actor)
          for (const destination of destinations) places.add(destination);
      }
      for (const place of places) {
        const start = { ...board, visitors: [{ actor, place }] };
        const representative = (action: string) => {
          // Movement, talk and listen have wait's board effect. Lighting is
          // location-independent. A new visitor can make any recall at home.
          if (action === "listen" || action === "talk" || action.startsWith("go ")) return false;
          if (action === "wait") return i === 0 && place === home;
          if (action === "light") return place === home;
          return !action.startsWith("recall ") || i === holders;
        };
        for (const { state } of game.transitions(start, actor, representative)) {
          if (holders > 1 && state.collected.length > board.collected.length)
            simultaneousExchanges++;
          visit(state);
        }
      }
    }
  }
  return { shared: { boards: queue.size, simultaneous, simultaneousExchanges }, recoveries };
}
