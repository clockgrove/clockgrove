// Only structured play_act fields can cross from a private transcript to a golden.
// The nested fields cover standing instructions and sealed visitor commands.
const fields = new Set(
  `kind exit act use knowHow task word item until minutes allowSkip result
  instruction perception time game sideId startId round orders type payload action option recipient schemaVersion
  quantity times unitPrice uses help give want giveQuantity wantQuantity entry choice
  objectId containerId toolId targetId characterId target thingId toId personId personaId
  placeId place thing with into to withObjectId spaceId recipeId settingId optionId proposalId
  tradeId holdingId pileId pieceIds pieceId stockId tillId purseId receiveId plotId sourceObjectId
  admit gameId confirm talkId retry materialId goodsId offerId stockTag quote undoId answer peer follow stepOut`.split(/\s+/u),
);
const handles = new Set(["confirm", "talkId", "retry"]);
const entities = new Set([
  "materialId", "goodsId", "peer", "follow",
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
    if (game.id && game.game?.id) visitor.games.set(game.id, game.game.id);
  if (answer.token) visitor.token = answer.token;
  if (answer.look) visitor.look = answer.look;
  if (answer.plot) visitor.offers = answer.plot.offers ?? [];
  if (answer.hint?.action) visitor.quotes.set(answer.hint.action.quote, answer.hint);
  visit(answer.plot);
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
    crossing:false,
    known: new Map(),
    games: new Map(),
    quotes: new Map(),
    offers: [],
    look: {},
    seen: new Set(),
    receipts: new Map(),
  };
  remember(visitor, joined, 0);
  return visitor;
}

// Compare only the caller's view, without instance ids, vote counts or private card data.
/** @param {string} field @param {Data} visitor @param {Data[]} visitors */
function visible(field, visitor, visitors) {
  /** @param {Data} person */
  const party = (person) => {
    const slot = visitors.findIndex(v => v.id === person.id);
    return slot < 0 ? {name:person.name} : {player:slot+1};
  };
  /** @param {Data} item */
  const side = item => item.kind ? {kind:item.kind, quantity:item.quantity} : {name:item.name};
  /** @type {Data[]} */
  const choices = field === "tradeId" ? visitor.offers :
    field === "proposalId" ? visitor.look.proposals ?? [] :
    visitor.look.holding?.pieces ?? [];
  return choices.map(item => ({
    id:item.id,
    match:field === "tradeId" ? {from:party(item.from), to:party(item.to), give:side(item.give), want:side(item.want)} :
      field === "proposalId" ? {setting:item.settingId, option:item.optionId} : {piece:item.name}
  }));
}

const dynamic = new Set(["tradeId","proposalId","pieceId","pieceIds"]);

/** @param {string} field @returns {never} */
function unsupported(field) { throw new Error("cannot save field " + field); }

/** @param {Data} input @param {Data} visitor @param {Data[]} visitors @param {number} step */
export function project(input, visitor, visitors, step) {
  for (const key of Object.keys(input))
    if (!["token","key","presents","turnMedia","action","retry","words","toolId","targetId"].includes(key)) unsupported(key);
  /** @param {string} key @param {any} value @returns {any} */
  function copy(key, value) {
    if (key === "quote") {
      const hint = visitor.quotes.get(value);
      if (!hint || hint.gameId !== input.action.gameId) unsupported(key);
      return {level:hint.level};
    }
    if (Array.isArray(value)) return value.map((item) => copy(key, item));
    if (value && typeof value === "object") {
      /** @type {Data} */
      const action = {};
      for (const [field,item] of Object.entries(value)) {
        if (field === "text" && ["attempt","talk","emote","write","say","whisper"].includes(value.kind)) continue;
        if (value.kind === "order" && field === "words") continue;
        if (["build","describe","name"].includes(value.kind) && ["name","description","returnExit","exit"].includes(field)) {
          const labels = {name:"Landmark "+step,description:"A landmark.",exit:"out-"+step,returnExit:"back-"+step};
          action[field] = labels[/** @type {keyof typeof labels} */(field)];
          continue;
        }
        if (!fields.has(field) || field === "item") unsupported(field);
        action[field] = copy(field,item);
      }
      return action;
    }
    if (typeof value !== "string") return value;
    if (handles.has(key)) {
      for (const [step, receipt] of visitor.receipts)
        if (receipt?.[key] === value) return { receipt: step };
      unsupported(key);
    }
    if (key === "gameId") {
      const game = visitor.games.get(value);
      if (!game) unsupported(key);
      return {game};
    }
    if (key === "undoId") {
      if (visitor.look.undo?.undoId !== value) unsupported(key);
      return {pending:true};
    }
    if (dynamic.has(key)) {
      const choices = visible(key,visitor,visitors);
      const match = choices.find(entry=>entry.id===value)?.match;
      if (!match || choices.filter(entry=>JSON.stringify(entry.match)===JSON.stringify(match)).length !== 1) unsupported(key);
      return {match};
    }
    if (entities.has(key)) {
      if (value === visitor.id) return { self: true };
      const slot = visitors.findIndex((other) => other.id === value);
      if (slot >= 0) {
        if (!visitor.seen.has(value)) unsupported(key);
        return { player: slot + 1 };
      }
      const reference = visitor.known.get(value);
      if (reference) {
        const matches = [...visitor.here].filter(id=>same(visitor.known.get(id),reference));
        if (matches.length > 1) unsupported(key);
        return { ...reference };
      }
      if ([...visitor.here].filter(id=>visitor.known.get(id)?.name===value).length > 1) unsupported(key);
      if (!visitor.seen.has(value) && !["give", "want", "thing", "target", "with"].includes(key))
        unsupported(key);
    }
    return value;
  }
  if (input.retry) return copy("", { kind: "retry", retry: input.retry });
  if (input.words !== undefined) return copy("",{kind:"words",...(input.toolId && {toolId:input.toolId}),...(input.targetId && {targetId:input.targetId})});
  const action = copy("", input.action);
  if (!action?.kind) unsupported("action");
  if (action.kind === "go") return {...action, kind:"move"};
  if (action.kind === "carry" && Object.keys(action).length===3 && ["pickup", "drop"].includes(action.act))
    return { kind: action.act, objectId: action.thingId };
  return action;
}

/** @param {Data} entry @param {Data} value */
function same(entry,value) {
 return entry?.name === value.name && (!value.description || value.description === entry.description) &&
          !!value.person === !!entry.person && !!value.carried === !!entry.carried;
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
      return matches[0].id;
    }
    if (key === "undoId" && value.pending) {
      const id = visitor.look.undo?.undoId;
      if (!id) throw new Error("missing undo request");
      return id;
    }
    if (dynamic.has(key) && value.match) {
      const matches = visible(key,visitor,visitors).filter(entry=>JSON.stringify(entry.match)===JSON.stringify(value.match));
      if (matches.length!==1) throw new Error("expected one matching "+key);
      return matches[0].id;
    }
    if (value.player) {
      const id = visitors[value.player - 1]?.id;
      if (!visitor.seen.has(id)) throw new Error(`player ${value.player} not perceived`);
      return id;
    }
    if (value.self) return visitor.id;
    if (entities.has(key) && value.name) {
      const scope = key==="want" ? visitor.known : here;
      const found = [...scope.keys()].filter(id=>same(visitor.known.get(id),value));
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
    if (call.name==="play_start" && !steps.length && call.input?.token) {
      visitors.length=0;
      slots.clear();
    }
    if (entering && !slots.has(identity)) {
      visitors.push(visitorOf(answer));
      slots.set(identity, visitors.length);
    }
    const player =
      slots.get(identity) ?? (call.player === undefined && visitors.length === 1 ? 1 : undefined);
    if (!player) return null;
    const visitor = visitors[player - 1];
    const { look, outcome } = answer;
    const mutation = ["play_act","play_leave","play_undo"].includes(call.name);
    if (mutation) {
      const {token,key,...args} = call.input;
      const input = call.name==="play_act" ? call.input : {action:{kind:call.name,...args}};
      const kind = input.action?.kind ?? (input.retry ? "retry":"words");
      const index = steps.length+1;
      let action;
      try {
        if (!outcome) unsupported("outcome");
        action = project(input, visitor, visitors,index);
      } catch (error) {
        throw new Error(`Step ${index} (${kind}): ${error.message}`);
      }
      const original = call.input.action;
      if (["build", "describe", "name"].includes(original?.kind)) {
        for (const field of ["name", "description", "exit", "returnExit"])
          if (original[field]) labels.set(original[field], action[field]);
      }
      const after = look && lookAt(look, visitor.known);
      if (after) visitor.here = after.ids;
      steps.push({
        player,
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
    } else if (look) visitor.here=lookAt(look, visitor.known).ids;
    if (answer.token) slots.set(answer.token,player);
    remember(visitor, answer, mutation ? steps.length : 0);
    if (call.name !== "play_games") continue;
    const step = steps.at(-1);
    if (!step) continue;
    const read = [...(answer.playing ?? []), ...(answer.ended ?? [])].find(
      (g) => g.id === game.id,
    );
    const me = read?.players.find((/** @type {Data} */ p) => p.you);
    if (me && (step.player === player || call === win)) {
      if (visitors.length>step.seated) step.afterJoin=visitors.length;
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
