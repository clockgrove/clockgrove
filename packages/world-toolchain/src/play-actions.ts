import { isDeepStrictEqual } from "node:util";
import {
  type DeclaredRule,
  sensesOf,
  type VisitorOffer,
  visitorsOf,
} from "../../application/src/index.js";
import { withOperands } from "../../application/src/visitor/operands.js";
import {
  type GameCondition,
  type GameDeclaration,
  TRY_RESULTS,
  type TryResult,
  type WorldState,
} from "../../domain/src/index.js";
import {
  validSpeechText,
  visitorDark,
  visitorHandle,
  visitorInView,
  visitorItem,
} from "../../kernel/src/index.js";
import type { VisitorPolicy } from "../../world-pack-sdk/src/index.js";
import { accountAction } from "./play-account.js";
import { type PieceAction, pieces } from "./play-pieces.js";
import { economyOf, type Position, person } from "./play-world.js";

type Ordinary =
  | { kind: "offer"; act: VisitorOffer["act"] }
  | { kind: "move"; exit: string }
  | { kind: "pickup" | "drop"; objectId: string }
  | { kind: "put"; objectId: string; containerId: string }
  | { kind: "use"; toolId: string; targetId: string; use: string }
  | { kind: "listen" | "touch" | "smell" | "taste" }
  | { kind: "light" | "extinguish"; target: string };

export type Step = { player: number; outcomes?: number[] } & (
  | PieceAction
  | { kind: "game-account"; answers: { answer: string; citation: string }[] }
  | { kind: "setup" | "fatal" }
  | (Ordinary & { result?: TryResult })
  | { kind: "leave" | "join" | "game-join" | "game-pass" }
  | { kind: "game-invite"; guest: number }
);

const fields = {
  pass: ["pieceId", "personId"],
  show: ["pieceId", "personId"],
  play: ["pieceId"],
  lay: ["holdingId", "pileId", "pieceIds"],
  "draw-card": ["holdingId", "pileId"],
  "game-account": ["answers"],
  setup: [],
  fatal: [],
  move: ["exit"],
  pickup: ["objectId"],
  drop: ["objectId"],
  put: ["objectId", "containerId"],
  use: ["toolId", "targetId", "use"],
  listen: [],
  touch: [],
  smell: [],
  taste: [],
  light: ["target"],
  extinguish: ["target"],
  join: [],
  leave: [],
  offer: ["act"],
  "game-join": [],
  "game-pass": [],
  "game-invite": ["guest"],
} satisfies Record<Step["kind"], string[]>;

export type ToolStep = {
  player: number;
  action: Record<string, unknown>;
  seated?: number;
  afterJoin?: number;
};

export function steps(text: string): Step[] | { acts: ToolStep[] } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return;
  }
  if (!Array.isArray(value)) return;
  const positive = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  const parsed: Step[] = [];
  const acts: ToolStep[] = [];
  for (const step of value) {
    if (!step || typeof step !== "object" || Array.isArray(step) || !positive(step.player)) return;
    const { player, ...action } = step;
    if (step.action) {
      if (
        typeof step.action.kind !== "string" ||
        (step.seated !== undefined && (!positive(step.seated) || step.seated < player)) ||
        (step.afterJoin !== undefined &&
          (!positive(step.afterJoin) || step.afterJoin < (step.seated ?? player)))
      )
        return;
      acts.push(step);
      continue;
    }
    if (typeof step.kind !== "string" || !step.kind) return;
    acts.push({ player, action });
    if (!Object.hasOwn(fields, step.kind)) continue;
    if (
      "outcomes" in step &&
      (!Array.isArray(step.outcomes) ||
        !step.outcomes.every(
          (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0,
        ))
    )
      return;
    const keys = fields[step.kind as Step["kind"]];
    if (
      "result" in step &&
      (!TRY_RESULTS.includes(step.result) ||
        ["pass", "show", "play", "lay", "draw-card"].includes(step.kind) ||
        step.kind === "setup" ||
        step.kind === "fatal" ||
        step.kind === "leave" ||
        step.kind === "join" ||
        step.kind.startsWith("game-"))
    )
      return;
    if (
      Object.keys(step).length !==
        2 + keys.length + Number("result" in step) + Number("outcomes" in step) ||
      !keys.every((k) =>
        k === "pieceIds"
          ? Array.isArray(step.pieceIds) &&
            step.pieceIds.every((p: unknown) => typeof p === "string")
          : k === "answers"
            ? Array.isArray(step.answers) &&
              step.answers.every(
                (a: Record<string, unknown>) =>
                  a && typeof a.answer === "string" && typeof a.citation === "string",
              )
            : k === "act"
              ? typeof step.act?.kind === "string"
              : k === "guest"
                ? positive(step[k])
                : typeof step[k] === "string" && step[k],
      )
    ) {
      // Guest commands can share a verb but use different operands, such as a game id.
      if (["move", "pickup", "drop"].includes(step.kind) || "result" in step) return;
      continue;
    }
    parsed.push(step);
  }
  return parsed.length === acts.length ? parsed : { acts };
}

function amountField(offer: VisitorOffer) {
  if (!offer.asks) return;
  if (offer.type === "visitor.wait" && offer.asks.minutes?.kind === "amount")
    return { field: "minutes", most: offer.asks.minutes.most };
  if (!offer.act.kind.startsWith("amount-")) return;
  for (const field of ["quantity", "times"]) {
    const ask = offer.asks[field];
    if (ask?.kind === "amount") return { field, most: ask.most };
  }
  return undefined;
}

// Bind only quantities the menu asks for. Whole goods have no such fields.
function tradeTerms(offer: VisitorOffer, act: VisitorOffer["act"]) {
  const base = { ...act };
  const amounts: Record<string, number> = {};
  for (const [field, ask] of Object.entries(offer.asks ?? {})) {
    const n = act[field];
    if (
      ask.kind !== "amount" ||
      typeof n !== "number" ||
      !Number.isSafeInteger(n) ||
      n < 1 ||
      n > ask.most
    )
      return;
    amounts[field] = n;
    delete base[field];
  }
  return isDeepStrictEqual(base, offer.act) ? amounts : undefined;
}

/** The offered act with the terms it asks for filled in, or undefined when `terms` is not that act. */
export function fillOffer(
  offer: VisitorOffer,
  terms: Readonly<Record<string, unknown>>,
  bounded = true,
): VisitorOffer | undefined {
  const rest = { ...terms };
  let filled = offer;
  if (offer.whole) {
    const { text } = rest;
    if (!validSpeechText(text)) return;
    delete rest.text;
    const { whole: _, ...spoken } = offer;
    filled = {
      ...spoken,
      act: { ...offer.act, text },
      payload: { ...offer.payload, text },
    };
  }
  const given: Record<string, string | number | readonly string[]> = {};
  const picked: Record<string, number> = {};
  for (const [field, ask] of Object.entries(offer.asks ?? {})) {
    const value = rest[field];
    delete rest[field];
    if (value === undefined) {
      if (ask.kind === "one" && !ask.needed) continue;
      return;
    }
    if (ask.kind === "one") {
      const at = ask.of.findIndex((one) => one.value === value || one.says === value);
      if (at < 0) return;
      picked[field] = at;
      given[field] = ask.of[at]!.value;
    } else if (ask.kind === "some") {
      const chosen = typeof value === "string" ? value.split(",").filter(Boolean) : value;
      if (
        !Array.isArray(chosen) ||
        !(chosen.length || ask.orNone) ||
        !chosen.every((one) => ask.keep?.includes(one) || ask.of.some((o) => o.value === one))
      )
        return;
      given[field] = [...new Set([...(ask.keep ?? []), ...chosen])];
    } else if (ask.kind === "amount") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return;
      if (bounded && value > ask.most) return;
      given[field] = value;
    } else {
      if (!validSpeechText(value) || value.length > (ask.most ?? Number.POSITIVE_INFINITY)) return;
      given[field] = value;
    }
  }
  if (!isDeepStrictEqual(rest, offer.act)) return;
  return offer.asks ? withOperands(filled, { given, picked }, "") : filled;
}

// Asking and claiming name what they act on even when a look won't suggest them.
function unresolved({ act, resident, type, unseen, whole }: VisitorOffer) {
  return whole || resident || (unseen && type !== "visitor.ask" && act.kind !== "own-claim");
}

function ordinary(action: Ordinary, offers: readonly VisitorOffer[]) {
  switch (action.kind) {
    case "offer": {
      for (const offer of offers) {
        if (offer.whole || Object.values(offer.asks ?? {}).some((ask) => ask.kind !== "amount")) {
          const filled = fillOffer(offer, action.act);
          if (!filled) continue;
          const { schemaVersion: _, ...payload } = filled.payload;
          return { type: filled.type, payload };
        }
        if (unresolved(offer)) continue;
        const { schemaVersion: _, ...payload } = offer.payload;
        if (offer.act.kind === "trade-offer") {
          const terms = tradeTerms(offer, action.act);
          if (terms)
            return {
              type: offer.type,
              payload: { action: { ...(payload.action as object), ...terms } },
            };
          continue;
        }
        if (!offer.asks && isDeepStrictEqual(offer.act, action.act))
          return { type: offer.type, payload };
        const amount = amountField(offer);
        if (!amount) continue;
        const { [amount.field]: n, ...base } = action.act;
        if (
          typeof n === "number" &&
          Number.isSafeInteger(n) &&
          n > 0 &&
          n <= amount.most &&
          isDeepStrictEqual(base, offer.act)
        )
          return {
            type: offer.type,
            payload:
              offer.type === "visitor.wait"
                ? { ...payload, minutes: n }
                : { action: { ...(payload.action as object), [amount.field]: n } },
          };
      }
      return;
    }
    case "move":
      return { type: "visitor.move", payload: { exit: action.exit } };
    case "use":
      return {
        type: "visitor.use",
        payload: { toolId: action.toolId, targetId: action.targetId, use: action.use },
      };
    case "pickup":
    case "drop":
    case "put":
      return {
        type: "visitor.mobility",
        payload: {
          action: action.kind === "put" ? { ...action, kind: "placeInContainer" } : action,
        },
      };
    default:
      return { type: "visitor.sense", payload: { action } };
  }
}

export function command(
  position: Position,
  step: Step,
  gameId: string | undefined,
  offers: readonly VisitorOffer[],
) {
  const { player: _, outcomes: _outcomes, ...action } = step;
  switch (action.kind) {
    case "pass":
    case "show":
    case "play":
      return { type: "visitor.commons", payload: { action } };
    case "game-account":
    case "lay":
    case "draw-card":
      return { type: "visitor.commons", payload: { action: { ...action, gameId } } };
    case "setup":
      return;
    case "fatal":
      return {
        type: "visitor.care",
        payload: { action: { kind: "fatal", agree: ["harm", "fatal"] } },
      };
    case "leave":
      return { type: "visitor.leave", payload: {} };
    case "join":
      return { type: "visitor.join", payload: {} };
    case "game-invite":
      return {
        type: "visitor.commons",
        payload: {
          action: {
            kind: action.kind,
            gameId,
            personaId: person(action.guest, position).personaId,
          },
        },
      };
    case "game-pass":
    case "game-join":
      return { type: "visitor.commons", payload: { action: { kind: action.kind, gameId } } };
    default: {
      const { result, ...plain } = action;
      const cmd = ordinary(plain, offers);
      if (!cmd) return;
      const { type, payload } = cmd;
      if (
        result &&
        (!gameId ||
          !["visitor.move", "visitor.mobility", "visitor.use", "visitor.sense"].includes(type))
      )
        return;
      return result
        ? { type: "visitor.try", payload: { gameId, result, type, action: payload } }
        : { type, payload };
    }
  }
}

// Only a name this player can distinguish may become an operand of a test.
function* handling(
  policy: VisitorPolicy,
  position: Position,
  player: number,
  space: string,
  objects: string[],
  scope: ReturnType<typeof actionScope>,
): Generator<Ordinary> {
  const { state } = position.document;
  const identity = person(player, position);
  const senses = sensesOf(visitorsOf(state), identity);
  const lit = !visitorDark(policy, space, state, senses);
  const current = {
    state,
    possessions: state.entities.flatMap(({ objectId, heldBy }) =>
      heldBy ? [{ objectId, holder: heldBy }] : [],
    ),
  };
  const view = visitorInView(policy, current, { ...identity, senses }, space);
  const things = policy.entities.flatMap((item) => {
    const local = view?.get(item.id);
    if (!local) return [];
    const name = visitorItem(policy, { ...identity, senses }, item, lit);
    return name?.id === visitorHandle(policy, item)
      ? [{ item, id: name.id, ...local, omitted: !lit && !local.held && !item.discoverBy }]
      : [];
  });
  for (const { item, id, held } of things) {
    if (objects.includes(item.id)) yield { kind: held ? "drop" : "pickup", objectId: id };
  }
  // The menu hides loose fixtures in darkness, but the command resolver
  // still accepts their public handles. Keep menu steps for all other pairs.
  if (lit) return;
  for (const target of things) {
    if (target.omitted && scope.light && target.item.light)
      yield {
        kind: senses.burning.includes(target.entity.objectId) ? "extinguish" : "light",
        target: target.id,
      };
    if (
      target.omitted &&
      scope.contents &&
      policy.mobility?.archetypes.some(
        (a) => a.container && a.id === target.entity.archetypeId.split("@")[0],
      )
    )
      for (const thing of things)
        if (thing.held) yield { kind: "put", objectId: thing.id, containerId: target.id };
    if (!scope.use || target.held || !target.item.targetUses) continue;
    for (const tool of things) {
      if (tool === target || !(tool.omitted || target.omitted)) continue;
      for (const use of tool.item.toolUses ?? [])
        if (target.item.targetUses.includes(use))
          yield { kind: "use", toolId: tool.id, targetId: target.id, use };
    }
  }
}

// These acts cannot change a place, possession, amount, way, element or anyone's health.
const QUIET = new Set([
  // Words, gestures and shown things only inform whoever perceives them. The search
  // supplies spoken passwords itself, and scripted encounters are never quiet.
  "say",
  "emote",
  "whisper",
  "talk",
  "show",
  "write",
  "reply",
  "question",
  "hear",
  // The search already chooses each player’s moves independently.
  "follow",
  "stop-following",
  // A look only informs the player.
  "examine",
  "observe",
  // A shove is contact without movement. A torn photo stays in hand, and a game that
  // tests its condition already tries every use.
  "shove",
  "tear",
  // A title can always be released or lent again by the one who claimed it.
  "own-keep",
  "own-release",
  "own-allow",
  "own-disallow",
  "claim",
  "keep",
  "name",
  "describe",
  // A thing made from the world's supply is new, so no declaration can name it.
  "make",
]);

// Follow declarations through boolean conditions and through the ways that
// can lead to them. A tool or key need not itself occur in an ending.
export function actionScope(
  policy: VisitorPolicy,
  game: GameDeclaration,
  players: number,
  objects: string[],
  declarations: readonly DeclaredRule[],
  givingUp: boolean,
  processTimes: bigint[],
) {
  // A held threshold only reads transfers. Other triggers may observe any act.
  const rules = declarations.length > 0;
  const allActs = declarations.some(
    ({ trigger }) => trigger.kind !== "threshold" || trigger.quantity !== "thing.held",
  );
  const conditions = new Set<GameCondition["is"]>();
  const waits = new Set(processTimes.map((ms) => Number((ms + 59999n) / 60000n)));
  const acts = new Set<string>();
  function visit(c: GameCondition) {
    if (c.is === "elapsed") waits.add(Math.ceil(c.ms / 60_000));
    if (c.is === "acted") acts.add(c.act);
    if (c.is === "not") visit(c.of);
    else if (c.is === "all" || c.is === "any") c.of.forEach(visit);
    else conditions.add(c.is);
  }
  for (const { when } of [...game.endings, ...(game.score?.points ?? []), ...(game.actRules ?? [])])
    visit(when);
  const exits = policy.spaces.flatMap((s) => s.exits);
  const tested = (kind: string) => game.tests?.some(({ act }) => act.kind === kind);
  const event = game.start.on === "event" ? game.start.type : undefined;
  const use =
    conditions.has("thing-state") ||
    tested("use") ||
    policy.entities.some((item) => item.visitorUses?.includes("open")) ||
    policy.stateConditions?.some((c) => c.actions?.length) ||
    exits.some((e) => e.requires?.state === "opened");
  const contents = conditions.has("thing-inside") || tested("put") || conditions.has("thing-in");
  const light =
    use ||
    policy.stateConditions?.some((c) => c.dark !== undefined) ||
    policy.spaces.some((s) => s.dark) ||
    exits.some((e) => e.requires?.state === "burning");
  const assistance = exits.some((e) => e.way?.high || e.way?.steady);
  const handling =
    objects.length > 0 || policy.fastenings?.length || contents || use || tested("sensed");
  const departure = players > 1;
  // Returning to entry can only repeat the independent walk in a game
  // with no shared handling, event, rules or seat dependencies.
  const reentry = !!(
    rules ||
    handling ||
    game.turns ||
    event ||
    game.space ||
    game.abandonAfterMs ||
    policy.playerNeeds
  );
  const agreeing = game.agreeing.result !== "neither" || game.agreeing.others !== "neither";
  const time =
    waits.size ||
    policy.bodies?.some((b) => b.tiredness) ||
    policy.tiredness ||
    policy.rousing ||
    game.abandonAfterMs;
  const shove =
    acts.has("shove") ||
    acts.has("use") ||
    event === "visitor.use" ||
    event === "visitor.shove" ||
    allActs;
  const needed =
    time ||
    agreeing ||
    givingUp ||
    policy.standingSounds?.length ||
    policy.entities.some((item) => item.manner?.heeds?.length) ||
    acts.size ||
    assistance ||
    policy.playerNeeds ||
    policy.holdings ||
    handling ||
    event ||
    light ||
    conditions.has("amount") ||
    policy.carrying;
  const words = policy.fastenings?.some((f) => f.word);
  const { shops, trading } = economyOf(policy) ?? {};
  const removal = policy.mobility?.bindings.map((b) => b.rules.removeFromContainer) ?? [];
  const removable = removal.includes("allow") && !removal.includes("deny");
  const declared = JSON.stringify([game, exits, policy.fastenings]);
  /** Breaking this thing can lose a goal, close a way or free what it contains. */
  function matters(id: unknown, { entities }: WorldState) {
    const item = policy.entities.find((one) => visitorHandle(policy, one) === id);
    const kind = entities.find((e) => e.objectId === item?.id)?.archetypeId.split("@")[0];
    return (
      !item ||
      !!item.light ||
      declared.includes(JSON.stringify(item.id)) ||
      policy.mobility?.archetypes.some((a) => a.container && a.id === kind)
    );
  }
  /** Whether an act the search leaves out demonstrably cannot affect the game. */
  function quiet({ act, type }: VisitorOffer) {
    const { kind } = act;
    if (QUIET.has(kind) || type === "visitor.sound") return true;
    // Exits, handling and turns generate these themselves, or their outcome is undeclared.
    if (["move", "pickup", "drop", "leave", "game-invite", "game-pass", "game-join"].includes(kind))
      return true;
    if (kind === "game-agree" || kind === "game-give-up") return true;
    if (kind === "game-start") return !policy.games?.some((g) => g.id === act.game && g.starts);
    // Nothing here is timed, hidden, wet, burning or in need of another pair of hands.
    if (type === "visitor.wait" || type === "visitor.sense") return true;
    if (["hold-for", "ask-hold", "accept-hold", "decline-hold", "end-hold"].includes(kind))
      return true;
    if (["steady", "leg-up", "hold-open"].includes(String(act.help ?? kind))) return true;
    if (kind === "put") return removable;
    // Too few players to carry a vote leave the shared settings as they are.
    if (kind === "propose" || kind === "vote") {
      const quorum = policy.commons?.quorum;
      return typeof quorum === "number" && players < quorum;
    }
    if (kind === "hit" || kind === "mend" || kind === "use") return true;
    // Quantities matter only where they are counted, spent or eaten.
    if (kind.startsWith("amount-"))
      return kind !== "amount-clash" && !shops && !trading && !policy.playerNeeds;
    // A stall needs a claimed pile and another player as its customer.
    return kind === "own-claim" && (!shops || players < 2);
  }
  function relevant({ act, type, asks }: VisitorOffer, state: WorldState) {
    const { kind, help } = act;
    if (
      [
        "move",
        "pickup",
        "drop",
        "leave",
        "game-start",
        "game-invite",
        "game-pass",
        "game-join",
      ].includes(kind)
    )
      return false;
    if (kind === "game-agree") return agreeing || acts.has(kind);
    if (kind === "game-give-up") return givingUp || acts.has(kind);
    if (type === "visitor.wait") return !!time || acts.has(kind) || type === event || allActs;
    if (type === "visitor.ask") return true;
    if (type === "visitor.shove") return shove;
    if (acts.has(kind)) return true;
    // A lesson that opens a use is learned by reading what it is in.
    if (kind === "read" && policy.knowHow?.some((lesson) => lesson.readIn?.length)) return !asks;
    if (words && ["examine", "read", "teach", "whisper"].includes(kind)) return !asks;
    if (allActs || (rules && type === "visitor.mobility")) return true;
    if (type === event || (policy.playerNeeds && type === "visitor.care")) return true;
    if (policy.holdings && ["lay", "draw-card"].includes(kind)) return true;
    if (kind === "smell" || kind === "taste") return true;
    if (kind === "listen" || kind === "touch")
      return (
        (kind === "listen" && policy.standingSounds?.length) ||
        policy.entities.some((item) => item.discoverBy === kind || item.group) ||
        policy.stateConditions?.some((c) => c.state === "found" && c.actions?.includes(kind)) ||
        game.tests?.some(({ act }) => act.kind === "sensed" && act.sense === kind)
      );
    if (type === "visitor.sense") return light || tested("sensed");
    if (kind === "give" || kind === "accept-gift" || kind === "bar" || kind === "brace")
      return true;
    if (type === "visitor.mobility") return kind !== "put" || contents || policy.carrying;
    if (use && (type === "visitor.use" || type === "visitor.tear")) return true;
    if (kind === "hit" || kind === "mend" || kind === "use") return matters(act.targetId, state);
    if (["fasten", "unfasten", "force"].includes(kind))
      return policy.fastenings?.length || policy.carrying;
    if (kind.startsWith("amount-")) return conditions.has("amount");
    if (kind === "say" && type === "visitor.say") return true;
    if (type !== "visitor.commons") return false;
    if (
      ["shop-buy", "shop-rent", "shop-work", "shop-sell"].includes(kind) ||
      kind.startsWith("trade-")
    )
      return true;
    if (["hold-for", "ask-hold", "accept-hold", "decline-hold", "end-hold"].includes(kind))
      return (
        assistance ||
        !!policy.carrying ||
        policy.entities.some((e) => e.manner?.heeds?.includes("hold"))
      );
    if (kind === "hold" || kind === "pour")
      return use || conditions.has("amount") || !!policy.waters;
    if (assistance && ["steady", "leg-up", "hold-open"].includes(String(help ?? kind))) return true;
    return kind === "lift" || kind === "let-go" || help === "lift";
  }
  return {
    waits,
    shove,
    acts,
    observes: (kind: string) => acts.has(kind) || allActs,
    expose:
      rules ||
      !!event ||
      conditions.has("player-holds-piece") ||
      acts.has("play") ||
      acts.has("show") ||
      acts.has("play-piece"),
    needed: rules || !!needed,
    departure,
    reentry,
    relevant,
    quiet,
    use: allActs || use || event === "visitor.use",
    contents: rules || contents || policy.carrying || event === "visitor.mobility",
    light: allActs || light || tested("sensed") || event === "visitor.sense",
  };
}

export async function* choices(
  position: Position,
  policy: VisitorPolicy,
  game: GameDeclaration,
  players: number,
  objects: string[],
  scope: ReturnType<typeof actionScope>,
  limit: number,
  menu: (player: number) => Promise<readonly VisitorOffer[] | undefined>,
  incomplete: (reason: string) => void,
): AsyncGenerator<Step[] | string> {
  const { state } = position.document;
  const open = state.games?.open.find((g) => g.game === game.id);
  const bodyOf = (player: number) =>
    state.visitors?.find((v) => v.personaId === person(player, position).personaId);
  const spaceOf = (player: number) => bodyOf(player)?.spaceId;
  for (let player = 1; player <= players; player++) {
    if ((!bodyOf(player) || scope.reentry) && !spaceOf(player) && !bodyOf(player)?.needs?.diedBy)
      yield [{ player, kind: "join" }];
  }
  // Try recipients first so a pending transfer can complete before unrelated floor positions.
  const turnOrder = Array.from({ length: players }, (_, i) => i + 1);
  const offered = (player: number) =>
    Number(
      state.gifts?.some((g) => g.to.personaId === person(player, position).personaId) ?? false,
    );
  if (state.gifts) turnOrder.sort((a, b) => offered(b) - offered(a));
  for (const player of turnOrder) {
    const { personaId } = person(player, position);
    const space = spaceOf(player);
    if (!space) continue;
    const needs = bodyOf(player)?.needs;
    if (needs?.diedBy) continue;
    if (needs?.health === 0 && policy.harm) yield [{ player, kind: "fatal" }];
    if (policy.holdings)
      for (const action of pieces(
        position,
        policy,
        player,
        open?.gameId,
        space,
        scope.expose,
        limit,
        incomplete,
      ))
        yield [{ player, ...action }];
    if (game.question && open && !open.accountHeld) {
      if (!policy.notebook) incomplete("unavailable evidence: game-account");
      const action = accountAction(position, player, game, incomplete);
      if (action) yield [{ player, ...action }];
    }
    const offers = scope.needed ? await menu(player) : [];
    if (!offers) {
      yield "visitor menu unavailable";
      return;
    }
    function* menuActions(transfers: boolean): Generator<Ordinary> {
      for (const offer of offers ?? []) {
        if (
          ["trade-offer", "trade-accept", "give", "accept-gift"].includes(offer.act.kind) !==
          transfers
        )
          continue;
        if (unresolved(offer)) {
          if (offer.unseen || scope.observes(offer.act.kind))
            incomplete("unresolved operands: " + offer.act.kind);
          continue;
        }
        if (!scope.relevant(offer, state)) {
          if (!scope.quiet(offer)) incomplete("untried act: " + offer.act.kind);
          continue;
        }
        if (offer.act.kind.startsWith("game-") && offer.act.gameId !== open?.gameId) continue;
        if (offer.act.kind === "trade-offer") {
          const give = offer.asks?.giveQuantity;
          const want = offer.asks?.wantQuantity;
          const most = give?.kind === "amount" ? give.most : 1;
          // The request has no public upper bound. Try the ordinary one-unit
          // request without looking at the other player's private supplies.
          for (let n = 1; n <= Math.min(limit, most); n++) {
            yield {
              kind: "offer",
              act: {
                ...offer.act,
                ...(give && { giveQuantity: n }),
                ...(want && { wantQuantity: 1 }),
              },
            };
          }
          if (want || most > limit) incomplete("amount limit: trade-offer");
        } else if (!offer.asks) yield { kind: "offer", act: offer.act };
        else {
          const amount = amountField(offer);
          if (!amount) {
            incomplete("unresolved operands: " + offer.act.kind);
            continue;
          }
          if (offer.type === "visitor.wait") {
            // Keep long waits from crowding all second acts out of the frontier.
            const minutes = new Set([1, ...scope.waits]);
            if (amount.most <= limit) for (let n = 2; n <= amount.most; n++) minutes.add(n);
            else incomplete("amount limit: " + offer.act.kind);
            for (const n of minutes)
              if (n > 0 && n <= amount.most)
                yield { kind: "offer", act: { ...offer.act, minutes: n } };
            continue;
          }
          // A count the visitor cannot see has an unbounded menu. Never use
          // the hidden stock as an oracle, or run past the author's budget.
          for (let n = 1; n <= Math.min(amount.most, limit); n++)
            yield { kind: "offer", act: { ...offer.act, [amount.field]: n } };
          if (amount.most > limit) incomplete("amount limit: " + offer.act.kind);
        }
      }
    }
    function* actions(): Generator<Ordinary> {
      // A drop now remembers its last carrier. Explore transfers before
      // those extra floor positions can fill the next breadth-first layer.
      yield* menuActions(true);
      for (const exit of policy.spaces.find((s) => s.id === space)?.exits ?? [])
        yield { kind: "move", exit: exit.name };
      if (scope.needed) yield* handling(policy, position, player, space!, objects, scope);
      yield* menuActions(false);
    }
    for (const action of actions()) {
      yield [{ player, ...action }];
      if (
        open &&
        game.tests?.length &&
        (action.kind !== "offer" ||
          ["put", "use", "listen", "touch", "light", "extinguish", "hide"].includes(
            action.act.kind,
          ))
      )
        yield TRY_RESULTS.map((result) => ({ player, ...action, result }));
    }

    const danger = policy.playerNeeds?.dangers?.find((d) => d.spaceId === space);
    if (danger && needs?.health) {
      const wait = offers.find((o) => o.act.kind === "wait" && o.asks?.minutes?.kind === "amount");
      const amount = wait && amountField(wait);
      if (amount) {
        // Waits take whole minutes. A longer exposure needs several waits.
        const minutes = Math.min(
          amount.most,
          Math.ceil((danger.fatalAfterMs - (needs.exposureMs ?? 0)) / 60_000),
        );
        if (minutes > 0) yield [{ player, kind: "offer", act: { kind: "wait", minutes } }];
      }
    }
    if (!open) continue;
    if (game.turns) yield [{ player, kind: "game-pass" }];
    if (
      game.start.on !== "players" ||
      open.players.length >= players + (game.turns?.characters?.length ?? 0)
    )
      continue;
    if (open.invited.some((p) => p.personaId === personaId)) yield [{ player, kind: "game-join" }];
    if (open.players.some((p) => p.personaId === personaId))
      for (let guest = 1; guest <= players; guest++) {
        const id = person(guest, position).personaId;
        if (
          state.visitors?.some((v) => v.personaId === id && v.spaceId === space) &&
          ![...open.players, ...open.invited].some((p) => p.personaId === id)
        )
          yield [{ player, kind: "game-invite", guest }];
      }
  }
  if (
    scope.departure &&
    turnOrder.filter((n) => spaceOf(n) && !bodyOf(n)?.needs?.diedBy).length > 1
  )
    for (let player = 1; player <= players; player++) {
      const body = bodyOf(player);
      if (!body?.spaceId || body.needs?.diedBy) continue;
      // A subset of a required body party is not a permitted starting party.
      if (
        policy.bodies &&
        game.starts &&
        open &&
        open.players.filter((p) => p.status === "playing").length <= game.players.min &&
        open.players.some((p) => p.status === "playing" && p.personaId === body.personaId)
      )
        continue;
      yield [{ player, kind: "leave" }];
    }
}
