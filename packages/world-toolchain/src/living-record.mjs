// Only structured play_act fields can cross from a private transcript to a golden.
// The nested fields cover standing instructions and sealed visitor commands.
const fields = new Set(
  `kind exit act use knowHow task word item until minutes allowSkip result
  instruction perception time game sideId startId round orders type payload action option recipient schemaVersion
  quantity times unitPrice uses help give want giveQuantity wantQuantity entry choice
  objectId containerId toolId targetId characterId target thingId toId personId personaId
  placeId place thing with into to withObjectId spaceId recipeId settingId optionId proposalId
  tradeId holdingId pileId pieceIds pieceId stockId tillId purseId receiveId plotId sourceObjectId
  admit gameId confirm talkId retry`.split(/\s+/u),
);
const handles = new Set(["confirm", "talkId", "retry"]);
const entities = new Set([
  "objectId",
  "containerId",
  "toolId",
  "targetId",
  "characterId",
  "target",
  "thingId",
  "toId",
  "personId",
  "personaId",
  "thing",
  "with",
  "into",
  "to",
  "withObjectId",
  "give",
  "want",
  "admit",
  "stockId",
  "tillId",
  "purseId",
  "receiveId",
  "sourceObjectId",
]);

/** @typedef {Record<string, any>} Data */

/** Only remember identifiers observed by this visitor. Receipt handles are scoped
 * to the act that issued them, never copied into the file.
 * @param {Data} visitor @param {Data} answer @param {number} step
 */
export function remember(visitor, answer, step) {
  /** @param {any} node */
  function visit(node) {
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === "string" && (key === "id" || key.endsWith("Id")))
        visitor.seen.add(value);
      else visit(value);
    }
  }
  for (const game of [...(answer.playing ?? []), ...(answer.invitations ?? [])])
    if (game.gameId && game.game?.id) visitor.games.set(game.gameId, game.game.id);
  visit(answer.look);
  visit(answer.items);
  visit(answer.outcome);
  visit(answer.may);
  visit(answer.playing);
  visit(answer.invitations);
  if (step) visitor.receipts.set(step, answer.outcome);
}

/** @param {Data} joined */
export function visitorOf(joined) {
  const visitor = {
    id: joined.personaId ?? joined.guestId ?? joined.look?.selfId,
    token: joined.token,
    known: new Map(),
    games: new Map(),
    seen: new Set(),
    receipts: new Map(),
  };
  remember(visitor, joined, 0);
  return visitor;
}

/** @param {Data} input @param {Data} visitor @param {Data[]} visitors */
function project(input, visitor, visitors) {
  /** @param {string} key @param {any} value @returns {any} */
  function copy(key, value) {
    if (Array.isArray(value)) return value.map((item) => copy(key, item));
    if (value && typeof value === "object") {
      const action = Object.fromEntries(
        Object.entries(value)
          .filter(([field]) => fields.has(field))
          .map(([field, item]) => [field, copy(field, item)]),
      );
      // Names, descriptions and new exit names are player-authored too.
      if (["build", "describe", "name"].includes(value.kind)) {
        action.name = "Landmark";
        action.description = "A landmark.";
        if (value.kind === "build") {
          action.exit = "out";
          action.returnExit = "back";
        }
      }
      if (value.kind === "order" && value.words !== undefined) action.words = "Hello.";
      return action;
    }
    if (typeof value !== "string") return value;
    if (handles.has(key)) {
      for (const [step, receipt] of visitor.receipts)
        if (receipt?.[key] === value) return { receipt: step };
      return { receipt: 0 };
    }
    if (key === "gameId") return { game: visitor.games.get(value) ?? true };
    if (entities.has(key)) {
      if (value === visitor.id) return { self: true };
      const slot = visitors.findIndex((other) => other.id === value);
      if (slot >= 0) {
        if (!visitor.seen.has(value)) throw new Error("unseen player");
        return { player: slot + 1 };
      }
      const reference = visitor.known.get(value);
      if (reference) return { ...reference };
      if (!visitor.seen.has(value) && !["give", "want", "thing", "target", "with"].includes(key))
        throw new Error("unseen operand");
    }
    return value;
  }
  if (input.retry) return copy("", { kind: "retry", retry: input.retry });
  const action = copy("", input.action ?? { kind: "attempt" });
  if (action.kind === "go") return { kind: "move", exit: action.exit };
  if (action.kind === "carry" && ["pickup", "drop"].includes(action.act))
    return { kind: action.act, objectId: action.thingId };
  return action;
}

/** @param {Data} action @param {Data} visitor @param {Data[]} visitors @param {any[]} games
 * @param {Map<string, unknown>} here */
export function bind(action, visitor, visitors, games, here) {
  /** @param {string} key @param {any} value @returns {any} */
  function resolve(key, value) {
    if (Array.isArray(value)) return value.map((item) => resolve(key, item));
    if (!value || typeof value !== "object") return value;
    if (value.receipt !== undefined) {
      const handle = visitor.receipts.get(value.receipt)?.[key];
      if (!handle) throw new Error(`missing ${key} from step ${value.receipt}`);
      return handle;
    }
    if (key === "gameId" && value.game) {
      const matches = games.filter((game) => value.game === true || game.game?.id === value.game);
      if (matches.length !== 1) throw new Error("expected one matching visible game");
      return matches[0].gameId;
    }
    if (value.player) {
      const id = visitors[value.player - 1]?.id;
      if (!visitor.seen.has(id)) throw new Error(`player ${value.player} not perceived`);
      return id;
    }
    if (value.self) return visitor.id;
    if (entities.has(key) && value.name) {
      const found = [...here.keys()].filter((id) => {
        const entry = visitor.known.get(id);
        return (
          entry.name === value.name &&
          (!value.description || value.description === entry.description) &&
          !!value.person === !!entry.person &&
          !!value.carried === !!entry.carried
        );
      });
      if (found.length !== 1) throw new Error(`${found.length} matches for "${value.name}"`);
      return found[0];
    }
    return Object.fromEntries(
      Object.entries(value).map(([field, item]) => [field, resolve(field, item)]),
    );
  }
  return resolve("", action);
}

/** @param {any[]} calls @param {(look:any,known:Map<string,any>)=>any} lookAt
 * @param {(answer:any)=>any} observe @returns {any[]|null} */
export function livingSteps(calls, lookAt, observe) {
  const winner = (/** @type {Data} */ game) =>
    game.players?.some((/** @type {Data} */ p) => p.you && p.result === "win");
  const win = calls.find(
    (c) => c?.name === "play_games" && !c.error && c.answer?.ended?.some(winner),
  );
  if (!win) return null;
  const game = win.answer.ended.find(winner);
  /** @type {Data[]} */
  const visitors = [];
  let town = false;
  const slots = new Map();
  const steps = [];
  // A renamed object can reappear in another player's inventory or room.
  // Replace the same authored label everywhere it recurs in the public observations.
  const labels = new Map();
  const publicName = (/** @type {string} */ value) => labels.get(value) ?? value;
  for (const call of calls) {
    if (!call || call.error) continue;
    const answer = call.answer ?? {};
    const world = call.worldId ?? answer.world?.worldId;
    if (win.worldId && world && world !== win.worldId) continue;
    const entering = ["play_start", "play_join"].includes(call.name);
    const identity = call.player ?? (entering ? answer.token : call.input?.token) ?? 1;
    if (entering && !slots.has(identity)) {
      if (!visitors.length) town = call.name === "play_join";
      visitors.push(visitorOf(answer));
      slots.set(identity, visitors.length);
    }
    const player =
      slots.get(identity) ?? (call.player === undefined && visitors.length === 1 ? 1 : undefined);
    if (!player) return null;
    const visitor = visitors[player - 1];
    const { look, outcome } = answer;
    if (call.name === "play_act") {
      if (!outcome) return null;
      let action;
      try {
        action = project(call.input, visitor, visitors);
      } catch {
        return null;
      }
      const original = call.input.action;
      if (["build", "describe", "name"].includes(original?.kind)) {
        for (const field of ["name", "description", "exit", "returnExit"])
          if (original[field]) labels.set(original[field], action[field]);
      }
      const after = look && lookAt(look, visitor.known);
      steps.push({
        player,
        ...(town && !steps.length && { town: true }),
        seated: visitors.length,
        action,
        ...(outcome.ruling && { ruled: true }),
        status: outcome.status,
        ...observe({
          outcome: outcome.code ?? "playing",
          look: look?.place,
          inventory: after?.answer.inventory,
        }),
      });
    } else if (look) lookAt(look, visitor.known);
    remember(visitor, answer, call.name === "play_act" ? steps.length : 0);
    if (call.name !== "play_games") continue;
    const step = steps.at(-1);
    if (!step) continue;
    const read = [...(answer.playing ?? []), ...(answer.ended ?? [])].find(
      (g) => g.gameId === game.gameId,
    );
    const me = read?.players.find((/** @type {Data} */ p) => p.you);
    if (me && (step.player === player || call === win)) {
      step.observer = player;
      step.game = game.game?.id;
      step.state.score = me.score ?? null;
      if (call === win) {
        if (step.outcome === "playing") step.outcome = "won";
        step.won = true;
        if (!labels.size) return steps;
        return JSON.parse(
          JSON.stringify(steps, (key, value) => {
            if (key === "carried" && Array.isArray(value)) return value.map(publicName).sort();
            return ["name", "description", "exit", "place", "thing", "target", "with"].includes(key)
              ? publicName(value)
              : value;
          }),
        );
      }
    }
  }
  return null;
}
