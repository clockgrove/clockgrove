import { isDeepStrictEqual } from "node:util";
import { scoresOf, standing } from "./living-score.mjs";

// Only structured play tool fields can cross from a private transcript to a golden.
// The nested fields cover standing instructions and sealed visitor commands.
const fields = new Set(
  `kind exit act use knowHow task word count until minutes allowSkip result
  instruction perception time game sideId startId round orders type payload action option recipient schemaVersion
  quantity times unitPrice uses help give want giveQuantity wantQuantity entry choice
  objectId containerId toolId targetId characterId target thingId toId personId personaId
  placeId place thing with into to withObjectId spaceId recipeId settingId optionId proposalId
  tradeId holdingId pileId pieceIds pieceId stockId tillId purseId receiveId plotId sourceObjectId
  admit gameId confirm talkId retry materialId goodsId offerId stockTag quote undoId answer point peer follow stepOut`.split(
    /\s+/u,
  ),
);
const handles = new Set(["confirm", "talkId", "retry"]);
const entities = new Set([
  "materialId",
  "goodsId",
  "peer",
  "follow",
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
    if (typeof node.stockId === "string" && typeof node.stockTag === "string") {
      const tags = visitor.stock.get(node.stockId) ?? [];
      if (tags.at(-1) !== node.stockTag) tags.push(node.stockTag);
      visitor.stock.set(node.stockId, tags);
    }
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === "string" && (key === "id" || key.endsWith("Id") || entities.has(key)))
        visitor.seen.add(value);
      else if (
        Array.isArray(value) &&
        (key.endsWith("Ids") || key === "inventory" || entities.has(key))
      ) {
        for (const item of value) {
          if (typeof item === "string") visitor.seen.add(item);
          else visit(item);
        }
      } else visit(value);
    }
  }
  for (const game of [...(answer.playing ?? []), ...(answer.invitations ?? [])])
    if (game.id && game.game?.id) visitor.games.set(game.id, game.game.id);
  if (answer.gameScore) visitor.games.set(answer.gameScore.id, answer.gameScore.game);
  if (answer.token) visitor.token = answer.token;
  if (answer.look) visitor.look = answer.look;
  if (answer.plot) visitor.offers = answer.plot.offers ?? [];
  if (answer.hint?.action)
    visitor.quotes.set(
      [answer.hint.gameId, answer.hint.action.quote].join("\0"),
      answer.hint.level,
    );
  if (answer.roster) visitor.roster = true;
  if (answer.may?.act) visitor.acts = answer.may.act;
  visit(answer);
  if (step && answer.outcome?.thingId) visitor.created.set(answer.outcome.thingId, step);
  if (step) visitor.receipts.set(step, answer.outcome);
}

/** @param {Data} joined */
export function visitorOf(joined) {
  const visitor = {
    id: joined.personaId ?? joined.guestId ?? joined.look?.selfId,
    token: joined.token,
    crossing: false,
    away: false,
    roster: false,
    acts: [],
    stock: new Map(),
    created: new Map(),
    here: new Set(),
    known: new Map(),
    games: new Map(),
    quotes: new Map(),
    offers: [],
    look: {},
    seen: new Set(),
    receipts: new Map(),
    keys: new Set(),
  };
  remember(visitor, joined, 0);
  return visitor;
}

// Compare only the caller's view, without instance ids, vote counts or private card data.
/** @param {string} field @param {Data} visitor @param {Data[]} visitors */
function visible(field, visitor, visitors) {
  /** @param {Data} person */
  const party = (person) => {
    const slot = visitors.findIndex((v) => person.id && v.id === person.id);
    return slot < 0 ? { name: person.name } : { player: slot + 1 };
  };
  /** @param {Data} item */
  const side = (item) =>
    item.kind ? { kind: item.kind, quantity: item.quantity } : { name: item.name };
  /** @type {Data[]} */
  const choices =
    field === "tradeId"
      ? visitor.offers
      : field === "proposalId"
        ? (visitor.look.proposals ?? [])
        : (visitor.look.holding?.pieces ?? []);
  return choices.map((item) => ({
    id: item.id,
    match:
      field === "tradeId"
        ? {
            from: party(item.from),
            to: party(item.to),
            give: side(item.give),
            want: side(item.want),
          }
        : field === "proposalId"
          ? { setting: item.settingId, option: item.optionId }
          : { piece: item.name },
  }));
}

const dynamic = new Set(["tradeId", "proposalId", "pieceId", "pieceIds"]);

// Some choices arrive only as complete acts, without a named game, offer or piece.
/** @param {Data} visitor @param {string} kind @param {string} key */
function offeredId(visitor, kind, key) {
  const ids = new Set();
  for (const act of visitor.acts) {
    if (act.kind !== kind) continue;
    for (const id of [act[key]].flat()) if (typeof id === "string") ids.add(id);
  }
  if (ids.size === 1) return ids.values().next().value;
}

/** @param {string} field @returns {never} */
function unsupported(field) {
  throw new Error("cannot save field " + field);
}

/** @param {Data} input @param {Data} visitor @param {Data[]} visitors @param {number} step @param {boolean} refused @param {Map<string,string>} [wording] */
export function project(input, visitor, visitors, step, refused, wording = new Map()) {
  for (const key of Object.keys(input))
    if (
      ![
        "token",
        "key",
        "presents",
        "turnMedia",
        "action",
        "retry",
        "words",
        "toolId",
        "targetId",
      ].includes(key)
    )
      unsupported(key);
  /** @param {string} key @param {any} value @returns {any} */
  function copy(key, value) {
    if (key === "quote") {
      const level = visitor.quotes.get([input.action.gameId, value].join("\0"));
      if (!level) unsupported(key);
      return { level };
    }
    if (Array.isArray(value)) return value.map((item) => copy(key, item));
    if (value && typeof value === "object") {
      /** @type {Data} */
      const action = {};
      for (const [field, item] of Object.entries(value)) {
        if (
          !key &&
          field === "text" &&
          ["attempt", "talk", "emote", "write", "say", "whisper"].includes(value.kind)
        )
          continue;
        if (!key && value.kind === "order" && field === "words") continue;
        if (
          !key &&
          ((["build", "describe", "name"].includes(value.kind) &&
            ["name", "description"].includes(field)) ||
            (value.kind === "build" && ["returnExit", "exit"].includes(field)))
        ) {
          const labels = {
            name: "Landmark " + step,
            description: "A landmark.",
            exit: "out-" + step,
            returnExit: "back-" + step,
          };
          action[field] =
            wording.get(step + "." + field) ?? labels[/** @type {keyof typeof labels} */ (field)];
          continue;
        }
        if (!fields.has(field)) unsupported(field);
        action[field] = copy(field, item);
      }
      return action;
    }
    if (typeof value !== "string") return value;
    if (key === "stockTag") {
      const tags = visitor.stock.get(input.action.stockId) ?? [];
      const index = tags.lastIndexOf(value);
      if (index < 0) unsupported(key);
      return { previous: tags.length - 1 - index };
    }
    if (handles.has(key) || key === "undoId") {
      for (const [step, receipt] of visitor.receipts)
        if (receipt?.[key] === value) return { receipt: step };
      if (key !== "undoId") unsupported(key);
    }
    if (
      refused &&
      !visitor.seen.has(value) &&
      (entities.has(key) || dynamic.has(key) || key === "gameId")
    )
      return value;
    if (key === "gameId" || dynamic.has(key) || key === "undoId") {
      const game = key === "gameId" && visitor.games.get(value);
      if (game) return { game };
      if (key === "undoId" && visitor.look.undo?.undoId === value) return { pending: true };
      if (dynamic.has(key)) {
        const choices = visible(key, visitor, visitors);
        const match = choices.find((entry) => entry.id === value)?.match;
        if (match) {
          if (choices.filter((entry) => isDeepStrictEqual(entry.match, match)).length !== 1)
            unsupported(key);
          return { match };
        }
      }
      if (offeredId(visitor, input.action.kind, key) === value) return { offered: true };
      if (key === "gameId" && visitor.seen.has(value)) return { game: true };
      unsupported(key);
    }
    if (entities.has(key)) {
      if (value === visitor.id) return { self: true };
      const slot = visitors.findIndex((other) => other.id === value);
      if (slot >= 0) {
        if (!visitor.seen.has(value)) unsupported(key);
        return { player: slot + 1 };
      }
      const created = visitor.created.get(value);
      if (created) return { created };
      const reference = visitor.known.get(value);
      if (reference) {
        const scope = key === "want" ? visitor.known.keys() : visitor.here;
        const matches = [...scope].filter((id) => same(visitor.known.get(id), reference));
        if (!matches.length && visitor.seen.has(value)) return value;
        if (matches.length !== 1 || matches[0] !== value) unsupported(key);
        return { ...reference };
      }
      if ([...visitor.here].filter((id) => visitor.known.get(id)?.name === value).length > 1)
        unsupported(key);
      // Some answers (including may.act) identify a pack operand without naming it.
      if (visitor.seen.has(value)) return value;
      // Only amount trades may use a resource kind instead of an observed thing.
      if (["give", "want"].includes(key) && input.action[key + "Quantity"] !== undefined)
        return value;
      if (!["thing", "target", "with"].includes(key)) unsupported(key);
    }
    return value;
  }
  if (input.retry) return copy("", { kind: "retry", retry: input.retry });
  if (input.words !== undefined)
    return copy("", {
      kind: "words",
      ...(input.toolId && { toolId: input.toolId }),
      ...(input.targetId && { targetId: input.targetId }),
    });
  const action = copy("", input.action);
  if (!action?.kind) unsupported("action");
  if (refused) return action;
  if (action.kind === "go") return { ...action, kind: "move" };
  if (
    action.kind === "carry" &&
    Object.keys(action).length === 3 &&
    ["pickup", "drop"].includes(action.act)
  )
    return { kind: action.act, objectId: action.thingId };
  return action;
}

/** @param {Data} entry @param {Data} value */
function same(entry, value) {
  return (
    entry?.name === value.name &&
    (!value.description || value.description === entry.description) &&
    !!value.person === !!entry.person &&
    !!value.carried === !!entry.carried
  );
}

/** @param {Data} action @param {Data} visitor @param {Data[]} visitors @param {any[]} games
 * @param {Map<string, unknown>} here */
export function bind(action, visitor, visitors, games, here) {
  /** @param {string} key @param {any} value @returns {any} */
  function resolve(key, value) {
    if (Array.isArray(value)) return value.map((item) => resolve(key, item));
    if (!value || typeof value !== "object") return value;
    if (value.offered) {
      const id = offeredId(visitor, action.kind, key);
      if (!id) throw new Error("expected one offered " + key);
      return id;
    }
    if (value.created !== undefined) {
      const id = visitor.receipts.get(value.created)?.thingId;
      if (!id) throw new Error("missing thing from step " + value.created);
      return id;
    }
    if (key === "stockTag" && value.previous !== undefined) {
      const stock = resolve("stockId", action.stockId);
      const tag = visitor.stock.get(stock)?.at(-1 - value.previous);
      if (!tag) throw new Error("missing stock quote");
      return tag;
    }
    if (value.receipt !== undefined) {
      const handle = visitor.receipts.get(value.receipt)?.[key];
      if (!handle) throw new Error(`missing ${key} from step ${value.receipt}`);
      return handle;
    }
    if (key === "gameId" && value.game) {
      const matches = games.filter((game) => value.game === true || game.game?.id === value.game);
      if (matches.length !== 1) throw new Error("expected one matching visible game");
      return matches[0].id;
    }
    if (key === "undoId" && value.pending) {
      const id = visitor.look.undo?.undoId;
      if (!id) throw new Error("missing undo request");
      return id;
    }
    if (dynamic.has(key) && value.match) {
      const matches = visible(key, visitor, visitors).filter((entry) =>
        isDeepStrictEqual(entry.match, value.match),
      );
      if (matches.length !== 1) throw new Error("expected one matching " + key);
      return matches[0].id;
    }
    if (value.player) {
      const id = visitors[value.player - 1]?.id;
      if (!visitor.seen.has(id))
        throw new Error(
          `expected player ${value.player}, got ${id ? "unperceived player" : "no player"}`,
        );
      return id;
    }
    if (value.self) return visitor.id;
    if (entities.has(key) && value.name) {
      const scope = key === "want" ? visitor.known : here;
      const found = [...scope.keys()].filter((id) => same(visitor.known.get(id), value));
      if (found.length !== 1)
        throw new Error(`expected one match for "${value.name}", got ${found.length}`);
      return found[0];
    }
    return Object.fromEntries(
      Object.entries(value).map(([field, item]) => [field, resolve(field, item)]),
    );
  }
  return resolve("", action);
}

/** @param {any[]} calls @param {(look:any,known:Map<string,any>)=>any} lookAt
 * @param {(answer:any)=>any} observe @param {Map<string,string>} [wording] @returns {any[]|null} */
export function livingSteps(calls, lookAt, observe, wording) {
  const { win } = standing(calls);
  if (!win) return null;
  const winningWorld = win.worldId ?? win.answer.world?.worldId;
  /** @type {Data[]} */
  const visitors = [];
  let town = false;
  const slots = new Map();
  const steps = [];
  // A renamed object can reappear in another player's inventory or room.
  // Replace the same authored label everywhere it recurs in the public observations.
  const labels = new Map();
  const descriptions = new Map();
  // Two rooms may both have an exit called "back". Scope both directions to their source.
  const exits = new Map();
  const rooms = new Map();
  const passage = (/** @type {string} */ room, /** @type {string} */ exit) =>
    JSON.stringify([room, exit]);
  const publicName = (/** @type {string} */ value) => labels.get(value) ?? value;
  for (const call of calls) {
    if (!call) continue;
    const denial =
      call.name === "play_act" && call.error && (call.answer?.code ?? call.answer?.error);
    if (call.error && !denial && !call.answer?.outcome) continue;
    const answer = call.answer ?? {};
    const world = call.worldId ?? answer.world?.worldId;
    if (winningWorld && world && world !== winningWorld) continue;
    const entering = ["play_start", "play_join"].includes(call.name);
    const identity = call.player ?? (entering ? answer.token : call.input?.token) ?? 1;
    if (call.name === "play_start" && !steps.length && call.input?.token) {
      visitors.length = 0;
      slots.clear();
    }
    const returning = call.name === "play_join" && slots.has(identity);
    if (entering && !slots.has(identity)) {
      if (!visitors.length) {
        // Only a join without a destination enters the shared town.
        town =
          call.name === "play_join" &&
          call.input?.invitation === undefined &&
          call.input?.worldId === undefined &&
          call.input?.worldName === undefined;
      }
      visitors.push(visitorOf(answer));
      slots.set(identity, visitors.length);
    }
    const player =
      slots.get(identity) ?? (call.player === undefined && visitors.length === 1 ? 1 : undefined);
    if (!player) {
      if (call.name === "play_act")
        throw new Error(
          `Step ${steps.length + 1} (${call.input?.action?.kind ?? call.name}): unknown player for field token`,
        );
      return null;
    }
    const visitor = visitors[player - 1];
    const { look } = answer;
    const outcome = answer.outcome ?? (denial ? { status: "refused", code: denial } : undefined);
    const mutation = returning || ["play_act", "play_leave", "play_undo"].includes(call.name);
    if (mutation) {
      const { token, key, ...args } = call.input ?? {};
      const input =
        call.name === "play_act" ? call.input : { action: { kind: call.name, ...args } };
      const kind = input.action?.kind ?? (input.retry ? "retry" : "words");
      /** @type {number} */
      const index = steps.length + 1;
      let action;
      try {
        if (!returning && !outcome) unsupported("outcome");
        // A repeated idempotency key may have returned a prior receipt without acting.
        if (key !== undefined) {
          if (visitor.keys.has(key)) unsupported("key");
          visitor.keys.add(key);
        }
        action = returning
          ? { kind: "play_join" }
          : project(input, visitor, visitors, index, outcome?.status === "refused", wording);
      } catch (error) {
        throw new Error(`Step ${index} (${kind}): ${error.message}`);
      }
      const original = call.input?.action;
      const room = visitor.look.place?.id;
      const way = exits.get(passage(room, original?.exit));
      if (typeof action.target === "string")
        action.target = exits.get(passage(room, action.target))?.exit ?? action.target;
      if (original?.kind === "build") {
        const door = {
          exit: action.exit,
          back: original.returnExit,
          returnExit: action.returnExit,
          name: action.name,
        };
        if (outcome.status === "committed") {
          exits.set(passage(room, original.exit), door);
          const to = look?.exits?.find((/** @type {Data} */ e) => e.id === original.exit)?.to;
          if (to) {
            rooms.set(to, door.name);
            exits.set(passage(to, door.back), { exit: door.returnExit });
          }
        }
      } else if (way) {
        action.exit = way.exit;
        if (original.kind === "go" && way.back && look?.place && outcome.status === "committed") {
          if (!rooms.has(look.place.id)) rooms.set(look.place.id, way.name);
          exits.set(passage(look.place.id, way.back), { exit: way.returnExit });
        }
      }
      if (
        ["build", "describe", "name"].includes(original?.kind) &&
        outcome.status === "committed"
      ) {
        if (original.name !== undefined) labels.set(original.name, action.name);
        if (original.description !== undefined)
          descriptions.set(original.description, action.description);
        if (original.kind === "describe") rooms.set(original.spaceId, action.name);
      }
      const after = look && lookAt(look, visitor.known);
      if (after) visitor.here = after.ids;
      const step = {
        player,
        ...(town && index === 1 && { town: true }),
        seated: visitors.length,
        ...(visitor.roster && { roster: true }),
        action,
        ...(original?.kind === "order" && original.words !== undefined && { wording: true }),
        ...(outcome?.ruling && { ruled: true }),
        ...(typeof outcome?.ruling?.changed === "boolean" && { changed: outcome.ruling.changed }),
        status: outcome?.status,
        ...observe({
          outcome: outcome?.code ?? "playing",
          look: rooms.has(look?.place?.id) ? { name: rooms.get(look.place.id) } : look?.place,
          inventory: after?.answer.inventory,
        }),
      };
      visitor.roster = false;
      steps.push(
        !labels.size
          ? step
          : JSON.parse(
              JSON.stringify(step, function (key, value) {
                // These labels are already public. Never translate an author's replacement twice.
                if (this === action && (key === "name" || key === "description")) return value;
                if (key === "place" && rooms.has(look?.place?.id)) return value;
                if (key === "description") return descriptions.get(value) ?? value;
                if (key === "carried" && Array.isArray(value)) return value.map(publicName).sort();
                return ["name", "place", "thing", "target", "with"].includes(key)
                  ? publicName(value)
                  : value;
              }),
            ),
      );
    } else if (look) visitor.here = lookAt(look, visitor.known).ids;
    if (answer.token) slots.set(answer.token, player);
    remember(visitor, answer, mutation ? steps.length : 0);
    const step = steps.at(-1);
    if (!step) continue;
    const me = scoresOf(call).at(-1);
    if (
      me &&
      (mutation || call.name === "play_games" || call === win) &&
      (step.player === player || call === win)
    ) {
      if (visitors.length > step.seated) step.afterJoin = visitors.length;
      step.observer = player;
      step.game = me.game;
      step.state.score = me.score ?? null;
      if (step.outcome === "playing" && me.result)
        step.outcome = me.result === "win" ? "won" : me.result;
      if (call === win) {
        step.won = true;
        return steps;
      }
    }
  }
  return null;
}
