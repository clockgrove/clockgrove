import { decodeOpaqueId, type ObjectId, type SpaceId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import {
  audibleStandingSounds,
  burningSpaces,
  canonicalBytes,
  decideVisitorAction,
  decideVisitorMobility,
  decideVisitorReferee,
  decideVisitorRefereeFound,
  decideVisitorSense,
  decideVisitorUse,
  describeUseCondition,
  emptyVisitorSenses,
  type LiveDecisionRecord,
  lookAsVisitor,
  type MobilityState,
  type ObjectUse,
  replayVisitorSense,
  resolveVisitorTarget,
  type SoundHearing,
  standingSoundChanges,
  type VisitorMap,
  type VisitorSenseFact,
  type VisitorSenses,
  visitorDark,
  visitorInventory,
  visitorItem,
  visitorRefereeChoices,
  visitorRefereeDiscoveryChoices,
} from "@clockgrove/kernel";
import type { GameFact, PrivateGameRules } from "@clockgrove/world-pack-sdk";
import { actionScene, type availableActions, type SceneThing, visitedRooms } from "./assists.js";
import { bytesEqual } from "./canonical-decode.js";
import { bindCave } from "./cave.js";
import { caveSessions } from "./cave-game.js";
import { type CaveChooser, caveGames } from "./cave-session.js";
import { bindExpedition } from "./expedition.js";
import { expeditionSessions } from "./expedition-game.js";
import { expeditionGames } from "./expedition-session.js";
import { type Hint, type HintResult, observations, selectHint } from "./hints.js";
import { SCENARIO_LIMITS } from "./scenario/document.js";
import { clonePlain } from "./scenario/support.js";
import { shortestWalkthrough } from "./walkthrough.js";

type SenseAction = Parameters<typeof decideVisitorSense>[3];

export type GameAction =
  | SenseAction
  | { readonly kind: "move"; readonly exit: string }
  | { readonly kind: "put"; readonly objectId: ObjectId; readonly containerId: ObjectId }
  | { readonly kind: "pickup" | "drop"; readonly objectId: ObjectId }
  | {
      readonly kind: "use";
      readonly toolId: ObjectId;
      readonly targetId: ObjectId;
      readonly use: ObjectUse;
    }
  | { readonly kind: "talk"; readonly characterId: string; readonly topic?: string }
  | { readonly kind: "say"; readonly text: string }
  | { readonly kind: "give"; readonly objectId: ObjectId; readonly characterId: string }
  | { readonly kind: "wait" }
  /** On a shared cave board, call back a thing another visitor carries, from home. */
  | { readonly kind: "recall"; readonly objectId: ObjectId }
  /** In a cave, bank a carried treasure at home; `drop` only sets a thing down there. */
  | { readonly kind: "deposit"; readonly objectId: ObjectId }
  | {
      readonly kind: "referee";
      readonly action: string;
      readonly toolId?: ObjectId;
      readonly targetId?: ObjectId;
      readonly ruling?: RefereeRuling;
    };

export interface PrivateGamePerson {
  readonly id: string;
  readonly name: string;
  readonly kind: "visitor" | "inhabitant";
}

export interface PrivateGameSpeech {
  readonly speaker: PrivateGamePerson;
  readonly text: string;
}

export type PrivateGamePerception =
  | ({ readonly kind: "speech" } & PrivateGameSpeech)
  | { readonly kind: "arrived" | "left"; readonly person: PrivateGamePerson }
  | { readonly kind: "act"; readonly person: PrivateGamePerson; readonly text: string };

type CharacterFact =
  | { readonly kind: "talked"; readonly characterId: string }
  | { readonly kind: "said" }
  | { readonly kind: "gave"; readonly objectId: string; readonly characterId: string }
  | { readonly kind: "waited" }
  | { readonly kind: "recalled"; readonly objectId: string }
  /** The expedition command a structured action played. */
  | {
      readonly kind: "expedition";
      readonly command: string;
      /** The action was fatal and answered `confirm`: it takes effect when repeated. */
      readonly warned?: true;
    };

export type RefereeProposal =
  | { readonly kind: "none" }
  | { readonly kind: "mark"; readonly grade: 1 | 2 | 3 }
  | { readonly kind: "found"; readonly thing: string };

export type RefereeRuling =
  | RefereeProposal
  | { readonly refused: "referee-off" | "referee-budget" | "referee-unavailable" };

/** What the referee may decide for one described action; the model picks `none` or one offer. */
export interface RefereeMenu {
  readonly action: string;
  readonly tool?: string;
  readonly target?: string;
  readonly conditions: ReturnType<typeof visitorRefereeDiscoveryChoices>["conditions"];
  readonly offers: readonly Exclude<RefereeProposal, { kind: "none" }>[];
}

type RefereeInput = Pick<
  Extract<GameAction, { kind: "referee" }>,
  "action" | "toolId" | "targetId"
>;

type RefereeEvent = { readonly kind: "referee" };

interface RefereeAnswer {
  readonly changed: boolean;
  readonly reason: string;
  readonly mark?: 1 | 2 | 3;
}

const noEffect = "That action has no supported effect here.";
const refereeRefusals = {
  "referee-off": "The referee is off for this game.",
  "referee-budget": "The referee has no budget left for this action.",
  "referee-unavailable": "The referee could not decide this action.",
} as const;

type Space = Parameters<typeof decideVisitorMobility>[0]["spaceDefinitions"][number];
export interface PrivateGameDefinition {
  readonly state: WorldState;
  readonly policy: VisitorMap & {
    readonly opening?: string;
    readonly game?: PrivateGameRules;
    readonly spaceDefinitions: readonly (Space & {
      readonly frame: { readonly frameId: string };
    })[];
  };
}

export interface Guest {
  readonly gameId: string;
  readonly guestId: string;
}

export interface GameIssuer {
  issue(): Guest;
}

export type GameEvent =
  | { readonly kind: "hint-request" }
  | ({ readonly kind: "hint"; readonly cause: number } & Hint)
  | ({ readonly kind: "started" } & Guest)
  | {
      readonly kind: "action";
      readonly action: GameAction;
      readonly event: GameFact | CharacterFact | RefereeEvent;
      readonly ruling?: RefereeAnswer;
      readonly facts?: readonly VisitorSenseFact[];
      /** A cave's live character choices for this action, replayed on resume. */
      readonly decisions?: readonly LiveDecisionRecord[];
    }
  | {
      readonly kind: "perception";
      readonly cause: number;
      readonly perception: PrivateGamePerception;
    }
  | { readonly kind: "hearing"; readonly cause: number; readonly hearing: SoundHearing }
  | { readonly kind: "point"; readonly id: string; readonly cause: number }
  | { readonly kind: "undo"; readonly action: number | null }
  | { readonly kind: "start-over" };

export interface SoundExplanation {
  readonly kind: SoundHearing["kind"];
  readonly text: string;
  readonly cause: number;
  readonly act: GameAction["kind"];
  readonly position: number;
}

interface Turn extends MobilityState {
  readonly senses: VisitorSenses;
  readonly changes: readonly SoundExplanation[];
  readonly spaceId: SpaceId;
  readonly earned: readonly EarnedPoint[];
  readonly outcome: "playing" | "won";
  readonly action: number;
}

export interface EarnedPoint {
  readonly id: string;
  readonly cause: number;
  readonly event: GameFact;
}

export type Refusal = { readonly code: string; readonly reason: string };

export interface GameAnswer extends Guest {
  readonly turn: number;
  readonly score: number;
  readonly maximumScore?: number;
  readonly rank?: string;
  readonly outcome: Turn["outcome"];
  readonly look: ReturnType<typeof lookAsVisitor>;
  readonly inventory: readonly {
    readonly id: ObjectId;
    readonly name: string;
    readonly description: string;
  }[];
  readonly people: readonly PrivateGamePerson[];
  readonly speech?: readonly PrivateGameSpeech[];
  readonly refusal?: Refusal;
  readonly sounds?: readonly string[];
  readonly changes?: readonly SoundExplanation[];
  readonly found?: readonly { readonly id: ObjectId; readonly name: string }[];
  /** The character choices and renewals behind this turn, recorded or fixed. */
  readonly explanations?: readonly string[];
  /** A shared board's treasures this visitor deposited; `score` is the board's common score. */
  readonly credit?: number;
  /** A shared board's visitors whose own lanterns burn, under per-visitor renewal. */
  readonly burningLanterns?: readonly string[];
  readonly ruling?: RefereeAnswer;
}

export interface GameSnapshot extends GameAnswer, MobilityState {
  readonly senses: VisitorSenses;
  readonly spaceId: SpaceId;
  readonly earned: Turn["earned"];
  readonly journal: GameEvent[];
}

/** A cave snapshot is its answer and journal; only an ordinary game adds its world state. */
export type PrivateGameSnapshot = GameAnswer & { readonly journal: GameEvent[] } & Partial<
    Omit<GameSnapshot, keyof GameAnswer | "journal">
  >;

/** Ordinary and cave games share one session interface. */
export interface PrivateGameSession {
  read(): GameAnswer;
  /**
   * `decisions` replays live character choices made by `decide` against this same state. With
   * `rebind`, it replays their choices against the menus regenerated for this game's guest.
   */
  act(action: GameAction, decisions?: readonly LiveDecisionRecord[], rebind?: boolean): GameAnswer;
  /** A cave asks `choose` for each character choice the action meets, without changing the game. */
  decide?(action: GameAction, choose: CaveChooser): Promise<readonly LiveDecisionRecord[]>;
  /** The recorded choices behind the action at a journal position, when it recorded any. */
  explanations?(position: number): readonly string[] | undefined;
  undo(): GameAnswer;
  startOver(): GameAnswer;
  why(): EarnedPoint[];
  hint(): HintResult;
  hintCosts(): { cause: number; cost: number }[];
  history(): { entry: GameEvent; place: string | undefined }[];
  whySounds(): SoundExplanation[];
  snapshot(): PrivateGameSnapshot;
}

/** A session as `start` and `resume` give it: a cave answers no referee, route or action list. */
export interface PlayableGameSession extends PrivateGameSession {
  /** The referee menu for one described action, or why the referee cannot rule on it. */
  referee(
    input: RefereeInput,
  ):
    | { readonly ok: false; readonly refusal: Refusal }
    | { readonly ok: true; readonly request: RefereeMenu };
  /** The route back to a visited place, by its name. */
  wayBack(
    place: string,
    occurrence?: number,
  ): ReturnType<ReturnType<typeof visitedRooms>["wayBack"]>;
  /** The actions the player could take now. */
  availableActions(): ReturnType<typeof availableActions>;
  /** The place, exits, things and actions a look shows, each by a public handle. */
  scene(): PrivateGameScene;
}

/** What a look shows: a place, exits and things by public handles, and the actions open now. */
export interface PrivateGameScene {
  readonly place?: { readonly id: string; readonly name: string; readonly description: string };
  readonly exits: readonly {
    readonly id: string;
    readonly name: string;
    readonly description: string;
  }[];
  readonly things: readonly SceneThing[];
  readonly actions: ReturnType<typeof availableActions>;
}

/**
 * A cave or an expedition plays no referee actions and offers no assists; it refuses rather
 * than fails.
 */
function caveSession(cave: PrivateGameSession): PlayableGameSession {
  const off: Refusal = { code: "referee-off", reason: refereeRefusals["referee-off"] };
  const { decide } = cave;
  return {
    ...cave,
    // The game itself refuses a referee action, so a refusal cancels a pending warning there
    // and its journal keeps the cancel; the answer carries the protocol's referee-off reason.
    act: (action, decisions, rebind) => {
      const answer = cave.act(action, decisions, rebind);
      return action.kind === "referee" ? { ...answer, refusal: off } : answer;
    },
    ...(decide && {
      decide: async (action, choose) =>
        action.kind === "referee" ? [] : decide.call(cave, action, choose),
    }),
    referee: () => ({ ok: false, refusal: off }),
    wayBack: () => null,
    availableActions: () => [],
    scene: () => ({ exits: [], things: [], actions: [] }),
  };
}

/** Narrow a snapshot to an ordinary game's; walkthroughs explore only ordinary games. */
export function ordinarySnapshot(snapshot: PrivateGameSnapshot): GameSnapshot {
  if (!snapshot.state || !snapshot.possessions || !snapshot.senses || !snapshot.spaceId)
    throw new Error("Expected an ordinary private game");
  return snapshot as GameSnapshot;
}

function matches(pattern: GameFact, event: GameFact | RefereeEvent) {
  switch (pattern.kind) {
    case "moved":
      return event.kind === "moved" && pattern.spaceId === event.spaceId;
    case "put":
      return (
        event.kind === "put" &&
        event.objectId === pattern.objectId &&
        event.containerId === pattern.containerId
      );
    case "use":
      return (
        event.kind === "use" && pattern.targetId === event.targetId && pattern.use === event.use
      );
    case "sensed":
      return event.kind === "sensed" && pattern.sense === event.sense;
    case "sound-stopped":
    case "sound-returned":
      return event.kind === pattern.kind && pattern.soundId === event.soundId;
    default:
      return (
        event.kind !== "referee" &&
        pattern.kind === event.kind &&
        "objectId" in event &&
        pattern.objectId === event.objectId
      );
  }
}

/** Bind a validated pack and its seeded state once. Only the embedding game holds the issuer. */
export function createPrivateGameWorld(
  definition: PrivateGameDefinition,
  trustedIssuer: GameIssuer,
) {
  const { policy, state } = structuredClone(definition);
  const { points = [], win, ranks = [] } = policy.game ?? {};
  const values = new Map(points.map(({ id, value }) => [id, value ?? 1]));
  const maximumScore =
    policy.game?.maximumScore ?? points.reduce((sum, point) => sum + (point.value ?? 1), 0);
  const titles = [...ranks].sort((a, b) => b.score - a.score);
  const protectedItems = policy.entities.some((item) => item.discoverBy || item.group);
  const hasSounds = !!policy.standingSounds?.length;
  const join = decideVisitorAction(policy, null, { kind: "join" });
  if (!join.ok) throw new Error(join.reason);
  const origin: Turn = {
    spaceId: join.spaceId,
    state,
    possessions: [],
    earned: [],
    outcome: "playing",
    action: 0,
    senses: emptyVisitorSenses,
    changes: [],
  };

  function session({ gameId, guestId }: Guest, turns: Turn[] = [origin]): PlayableGameSession {
    if (policy.game?.expedition) throw new Error("Use the expedition session for this game");
    if (policy.game?.cave) throw new Error("Use the cave session for this game");
    const personaId = decodeOpaqueId(guestId, "WorldPersonaId");
    decodeOpaqueId(gameId, "GameId");
    const journal: GameEvent[] = [{ kind: "started", gameId, guestId }];
    // Kernel transitions replace state, so prior turns can share unchanged entities.
    let seen = observations();
    let rooms = visitedRooms(policy);
    let level: Hint["level"] = "nudge";
    let charges = 0;
    const costs: { cause: number; cost: number }[] = [];
    let route: GameAction[] | undefined;
    let pending: GameAction | undefined;
    function progress() {
      pending = undefined;
      level = "nudge";
    }
    function hint(): HintResult {
      const result = selectHint(policy, seen, read(), current().earned, level, () => {
        route ??= shortestWalkthrough(policy, () => session({ gameId, guestId }, [...turns]));
        return route?.[0];
      });
      if ("refusal" in result) return result;
      const { cost } = result.hint;
      if (!Number.isSafeInteger(charges + cost))
        return { refusal: { code: "no-hint", reason: "The hint cost exceeds the score range." } };
      const cause = journal.push({ kind: "hint-request" });
      journal.push({ kind: "hint", cause, ...result.hint });
      costs.push({ cause, cost });
      charges += cost;
      pending = route?.[0];
      level = level === "nudge" ? "pointer" : "answer";
      return result;
    }
    const current = () => turns[turns.length - 1]!;
    function publicId(id: string) {
      const { spaceId, state, senses } = current();
      const item = policy.entities.find((item) => item.id === id);
      if (!item?.discoverBy && !item?.group) return decodeOpaqueId(id, "ObjectId");
      // Only a discovered individual can have been held or scored.
      return visitorItem(
        policy,
        { personaId, senses },
        item,
        !visitorDark(policy, spaceId, state, senses),
      )!.id;
    }
    // Resolve handles while the player can still distinguish the targets.
    function publicEvent<E extends GameFact | RefereeEvent>(event: E): E;
    function publicEvent(event: GameFact | RefereeEvent): GameFact | RefereeEvent {
      if (event.kind === "referee") return event;
      if (event.kind === "put")
        return {
          ...event,
          objectId: publicId(event.objectId),
          containerId: publicId(event.containerId),
        };
      if ("objectId" in event) return { ...event, objectId: publicId(event.objectId) };
      if ("targetId" in event) return { ...event, targetId: publicId(event.targetId) };
      return event;
    }
    // One entry per carried thing, each read as its `look.entities` entry did;
    // grouped things share their group's handle, name and description.
    function carried(): GameAnswer["inventory"] {
      const { spaceId, state, possessions, senses } = current();
      const lit = !visitorDark(policy, spaceId, state, senses);
      const entries: GameAnswer["inventory"][number][] = [];
      for (const id of visitorInventory(possessions, personaId)) {
        const item = policy.entities.find((item) => item.id === id);
        if (!item) continue;
        const view = visitorItem(policy, { personaId, senses }, item, lit);
        if (!view) continue;
        const entity = state.entities.find((entity) => entity.objectId === id);
        const description =
          item.group && lit
            ? view.description
            : view.description + describeUseCondition(entity?.useCondition);
        entries.push({ id: view.id, name: view.name, description });
      }
      return entries;
    }
    function why() {
      return clonePlain([...current().earned]);
    }
    function read(
      refusal?: Refusal,
      found?: GameAnswer["found"],
      changes?: Turn["changes"],
      ruling?: RefereeAnswer,
    ): GameAnswer {
      const { spaceId, state, possessions, outcome, earned, senses } = current();
      const score = earned.reduce((sum, point) => sum + values.get(point.id)!, 0) - charges;
      const rank = titles.find((title) => title.score <= score)?.title;
      return clonePlain({
        gameId,
        guestId,
        turn: turns.length - 1,
        score,
        ...(points.length && { maximumScore }),
        ...(rank && { rank }),
        outcome,
        look: lookAsVisitor(policy, spaceId, state, possessions, { personaId, senses }),
        inventory: carried(),
        people: [],
        ...(hasSounds
          ? {
              sounds: audibleStandingSounds(
                policy,
                spaceId,
                new Set(burningSpaces(state, senses)),
                state,
              ),
            }
          : {}),
        ...(found?.length ? { found } : {}),
        ...(changes?.length ? { changes } : {}),
        ...(refusal ? { refusal: { code: refusal.code, reason: refusal.reason } } : {}),
        ...(ruling && { ruling }),
      });
    }
    // Keep the view at each journal position, including visits later undone or reset.
    const places = new Map<number, string>();
    function remember(position: number, answer: GameAnswer) {
      if (seen.record(answer)) progress();
      if (answer.look.ok) {
        places.set(position, answer.look.name);
        const { spaceId, state, senses } = current();
        rooms.record(answer.look, visitorDark(policy, spaceId, state, senses), {
          personaId,
          senses,
        });
      }
      return answer;
    }
    remember(1, read());
    function blocked(): Refusal | undefined {
      if (current().outcome === "won")
        return { code: "won", reason: "Undo or start over to play again." };
      if (turns.length > SCENARIO_LIMITS.steps)
        return { code: "turn-limit", reason: "Undo or start over to continue." };
      return undefined;
    }
    function visitorOf(before: Turn) {
      return {
        personaId,
        senses: before.senses,
        spaceId: before.spaceId,
        roles: ["visitor"],
        presentPersonas: [],
      };
    }
    function resolverOf(before: Turn) {
      const visitor = visitorOf(before);
      return (objectId: ObjectId) =>
        protectedItems
          ? resolveVisitorTarget(policy, before, visitor, objectId)
          : { ok: true as const, objectId };
    }
    function refereeMenu(input: RefereeInput) {
      const { action, toolId, targetId } = input;
      // The HTTP layer validates first, so a bad text here is a caller bug.
      if (
        typeof action !== "string" ||
        !action.trim() ||
        action.length > 512 ||
        action.includes("\u0000") ||
        !action.isWellFormed()
      )
        throw new Error("Invalid referee action text");
      if ((toolId === undefined) !== (targetId === undefined))
        throw new Error("Referee tool and target go together");
      const refused = (refusal: Refusal) => ({ ok: false, refusal }) as const;
      const stop = blocked();
      if (stop) return refused(stop);
      const before = current();
      const visitor = visitorOf(before);
      let pair: { toolId: ObjectId; targetId: ObjectId } | undefined;
      let menu: Pick<RefereeMenu, "conditions"> & {
        offers: readonly ({ kind: string } & Partial<{ grade: 1 | 2 | 3; thing: string }>)[];
      };
      if (toolId !== undefined && targetId !== undefined) {
        const resolve = resolverOf(before);
        const tool = resolve(toolId);
        const target = resolve(targetId);
        if (!target.ok && target.code === "group") return refused(target);
        if (!tool.ok) return refused(tool);
        if (!target.ok) return refused(target);
        pair = { toolId: tool.objectId, targetId: target.objectId };
        const choices = visitorRefereeChoices(policy, before, visitor, pair);
        if (!choices.ok) return refused(choices);
        menu = choices;
      } else menu = visitorRefereeDiscoveryChoices(policy, before, visitor);
      // The shared world asks to confirm a strike on an irreversible target; a private game has no
      // confirmation step, so its referee never offers one.
      const rule = pair && policy.entities.find((item) => item.id === pair.targetId);
      const confirm = !!(rule?.irreversible || rule?.irreversibleUses?.includes("strike"));
      const offers = menu.offers.flatMap((offer): RefereeMenu["offers"] =>
        offer.kind === "mark"
          ? confirm
            ? []
            : [{ kind: "mark", grade: offer.grade! }]
          : offer.kind === "found"
            ? [{ kind: "found", thing: offer.thing! }]
            : [],
      );
      if (!offers.length) return refused({ code: "no-effect", reason: noEffect });
      const description = (id: ObjectId) => {
        const item = policy.entities.find((item) => item.id === id)!;
        return `${item.name}: ${item.description}`;
      };
      const request: RefereeMenu = {
        action,
        ...(pair && { tool: description(pair.toolId), target: description(pair.targetId) }),
        conditions: menu.conditions,
        offers,
      };
      return { ok: true, request, pair } as const;
    }
    function referee(input: RefereeInput) {
      const menu = refereeMenu(input);
      if (!menu.ok) return clonePlain({ ok: false, refusal: menu.refusal } as const);
      return clonePlain({ ok: true, request: menu.request } as const);
    }
    function decide(input: GameAction) {
      const before = current();
      const stop = blocked();
      if (stop) return { ok: false, ...stop } as const;
      const { kind } = input;
      let action: GameAction;
      const visitor = visitorOf(before);
      let { spaceId, state, possessions } = before;
      const resolve = resolverOf(before);
      let event: GameFact | RefereeEvent;
      let ruling: RefereeAnswer | undefined;
      let senses = before.senses;
      let facts: readonly VisitorSenseFact[] = [];
      let found: GameAnswer["found"];
      switch (kind) {
        case "move": {
          action = { kind, exit: input.exit };
          const route = decideVisitorAction(policy, spaceId, action, { ...visitor, state });
          if (!route.ok) return route;
          spaceId = route.spaceId;
          if (visitorInventory(possessions, personaId).length) {
            const space = policy.spaceDefinitions.find((space) => space.id === spaceId);
            if (!space) throw new Error("Missing destination frame");
            const crossing = decideVisitorMobility(policy, before, visitor, {
              kind: "crossSpace",
              spaceId,
              frameId: decodeOpaqueId(space.frame.frameId, "SpatialFrameId"),
            });
            if (!crossing.ok) return crossing;
            ({ state, possessions } = crossing);
          }
          if (route.transition?.kind === "moved")
            senses = replayVisitorSense(senses, { ...route.transition, personaId });
          event = { kind: "moved", spaceId };
          break;
        }
        case "put": {
          const object = resolve(input.objectId);
          if (!object.ok) return object;
          const container = resolve(input.containerId);
          if (!container.ok) return container;
          const result = decideVisitorMobility(policy, before, visitor, {
            kind: "placeInContainer",
            objectId: object.objectId,
            containerId: container.objectId,
          });
          if (!result.ok) return result;
          ({ state, possessions } = result);
          action = { kind, objectId: input.objectId, containerId: input.containerId };
          event = {
            kind,
            objectId: object.objectId,
            containerId: container.objectId,
          };
          break;
        }
        case "pickup":
        case "drop": {
          action = { kind, objectId: input.objectId };
          const target = resolve(action.objectId);
          if (!target.ok) return target;
          const { objectId } = target;
          const containerId =
            kind === "pickup"
              ? state.entities.find((entity) => entity.objectId === objectId)?.containment
                  ?.containerId
              : undefined;
          const result = decideVisitorMobility(
            policy,
            before,
            visitor,
            containerId
              ? { kind: "removeFromContainer", objectId, containerId }
              : { kind, objectId },
          );
          if (!result.ok) return result;
          ({ state, possessions } = result);
          event = { kind: action.kind, objectId: target.objectId };
          break;
        }
        case "use": {
          action = { kind, toolId: input.toolId, targetId: input.targetId, use: input.use };
          const tool = resolve(action.toolId);
          const target = resolve(action.targetId);
          if (!target.ok && target.code === "group") return target;
          if (!tool.ok) return tool;
          if (!target.ok) return target;
          const result = decideVisitorUse(policy, before, visitor, {
            ...action,
            toolId: tool.objectId,
            targetId: target.objectId,
          });
          if (!result.ok) return result;
          state = result.state;
          event = { kind: "use", targetId: target.objectId, use: action.use };
          break;
        }
        case "listen":
        case "touch":
        case "light":
        case "extinguish": {
          action =
            kind === "light" || kind === "extinguish" ? { kind, target: input.target } : { kind };
          const result = decideVisitorSense(policy, before, visitor, action);
          if (!result.ok) return result;
          facts = result.facts;
          found = result.found;
          senses = facts.reduce(replayVisitorSense, senses);
          event = { kind: "sensed", sense: kind };
          break;
        }
        case "talk":
        case "give":
          return {
            ok: false,
            code: "unknown-character",
            reason: "No one here answers to that name.",
          } as const;
        case "deposit":
          return {
            ok: false,
            code: "policy-denied",
            reason: "Nothing here takes deposits.",
          } as const;
        case "say":
        case "wait":
        case "recall":
          return {
            ok: false,
            code: "policy-denied",
            reason: "Nothing here listens or moves on its own.",
          } as const;
        case "referee": {
          const menu = refereeMenu(input);
          if (!menu.ok) return { ...menu.refusal, ok: false } as const;
          const given = input.ruling;
          if (!given)
            return {
              ok: false,
              code: "referee-off",
              reason: refereeRefusals["referee-off"],
            } as const;
          if ("refused" in given)
            return {
              ok: false,
              code: given.refused,
              reason: refereeRefusals[given.refused],
            } as const;
          const proposal: RefereeProposal =
            given.kind === "mark"
              ? { kind: "mark", grade: given.grade }
              : given.kind === "found"
                ? { kind: "found", thing: given.thing }
                : { kind: "none" };
          if (
            proposal.kind !== "none" &&
            !menu.request.offers.some((offer) =>
              offer.kind === "mark"
                ? proposal.kind === "mark" && proposal.grade === offer.grade
                : proposal.kind === "found" && proposal.thing === offer.thing,
            )
          )
            throw new Error("Referee ruling was not offered");
          action = {
            kind,
            action: input.action,
            ...(input.toolId !== undefined && { toolId: input.toolId }),
            ...(input.targetId !== undefined && { targetId: input.targetId }),
            ruling: proposal,
          };
          event = { kind: "referee" };
          ruling = { changed: false, reason: noEffect };
          if (proposal.kind === "mark") {
            const eventId = decodeOpaqueId(String(journal.length + 1), "EventId");
            const result = decideVisitorReferee(
              policy,
              before,
              visitor,
              menu.pair!,
              eventId,
              proposal,
            );
            if (result.changed) {
              state = result.state;
              ruling = {
                changed: true,
                reason: "The tool left a mark on the target.",
                mark: proposal.grade,
              };
            } else ruling = { changed: false, reason: result.reason };
          } else if (proposal.kind === "found") {
            const result = decideVisitorRefereeFound(policy, before, visitor, proposal)!;
            if (result.changed) {
              senses = replayVisitorSense(senses, result.fact);
              facts = [result.fact];
              found = [result.found];
              ruling = { changed: true, reason: `You discovered ${result.found.name}.` };
            } else ruling = { changed: false, reason: result.reason };
          }
          break;
        }
        default:
          throw new Error("Unknown game action");
      }
      return {
        ok: true,
        before,
        visitor,
        kind,
        action,
        event,
        ruling,
        facts,
        spaceId,
        state,
        senses,
        possessions,
        found,
      } as const;
    }
    function act(input: GameAction) {
      const result = decide(input);
      if (!result.ok) return read(result);
      const {
        before,
        visitor,
        kind,
        action,
        event,
        ruling,
        facts,
        spaceId,
        state,
        senses,
        possessions,
        found,
      } = result;
      const cause = journal.push({
        kind: "action",
        action,
        event,
        ...(ruling && { ruling }),
        ...(facts.length ? { facts } : {}),
      });
      const causes: { cause: number; event: GameFact | RefereeEvent }[] = [{ cause, event }];
      const changes: SoundExplanation[] = [];
      if (hasSounds) {
        const hearings = standingSoundChanges(
          policy,
          decodeOpaqueId(String(cause), "CommandId"),
          new Map([[personaId, spaceId]]),
          new Set(burningSpaces(before.state, before.senses)),
          new Set(burningSpaces(state, senses)),
          { before: before.state, after: state },
        );
        for (const hearing of hearings) {
          const position = journal.push({ kind: "hearing", cause, hearing });
          changes.push({ kind: hearing.kind, text: hearing.text, cause, act: kind, position });
          causes.push({ cause: position, event: { kind: hearing.kind, soundId: hearing.soundId } });
        }
      }
      const earned = [...before.earned];
      for (const { id, when } of points) {
        const match = causes.find(({ event }) => matches(when, event));
        if (match && match.event.kind !== "referee" && !earned.some((point) => point.id === id)) {
          journal.push({ kind: "point", id, cause: match.cause });
          earned.push({ id, cause: match.cause, event: publicEvent(match.event) });
        }
      }
      const won =
        win &&
        ("points" in win
          ? win.points.every((id) => earned.some((point) => point.id === id))
          : causes.some(({ event }) => matches(win, event)));
      // Compare public operands before the action changes what can be resolved.
      if (earned.length > before.earned.length || (pending && followed(pending))) progress();
      function followed(step: GameAction) {
        if (action.kind !== step.kind) return false;
        function same(left: string, right: string) {
          if (left === right) return true;
          const a = resolveVisitorTarget(policy, before, visitor, left);
          const b = resolveVisitorTarget(policy, before, visitor, right);
          return a.ok && b.ok && a.objectId === b.objectId;
        }
        switch (step.kind) {
          case "move":
            return action.kind === "move" && action.exit === step.exit;
          case "pickup":
          case "drop":
            return "objectId" in action && same(action.objectId, step.objectId);
          case "put":
            return (
              action.kind === "put" &&
              same(action.objectId, step.objectId) &&
              same(action.containerId, step.containerId)
            );
          case "use":
            return (
              action.kind === "use" &&
              action.use === step.use &&
              same(action.toolId, step.toolId) &&
              same(action.targetId, step.targetId)
            );
          case "light":
          case "extinguish":
            return "target" in action && same(action.target, step.target);
          case "touch":
          case "listen":
            return true;
          default:
            return false;
        }
      }
      turns.push({
        action: cause,
        senses,
        changes,
        state,
        possessions,
        spaceId,
        earned,
        outcome: won ? "won" : "playing",
      });
      route = undefined;
      return remember(cause, read(undefined, found, changes, ruling));
    }
    function undo() {
      route = undefined;
      const removed = turns.length > 1 ? turns.pop() : undefined;
      journal.push({ kind: "undo", action: removed?.action ?? null });
      return remember(journal.length, read());
    }
    function startOver() {
      progress();
      seen = observations();
      rooms = visitedRooms(policy);
      charges = 0;
      costs.length = 0;
      route = undefined;
      turns.length = 1;
      journal.push({ kind: "start-over" });
      return remember(journal.length, read());
    }
    function scene() {
      const before = current();
      const { spaceId, state, senses } = before;
      const visitor = { personaId, spaceId, senses };
      const exits = rooms.exits(spaceId);
      const answer = read();
      return {
        spaceId,
        answer,
        exits,
        ...actionScene(
          answer,
          exits,
          seen.names,
          policy,
          state,
          visitor,
          (target, itemId) => {
            const resolved = resolveVisitorTarget(policy, before, visitor, target);
            return resolved.ok && resolved.objectId === itemId;
          },
          protectedItems,
          (action) => decide(action).ok,
        ),
      };
    }
    function snapshot(): GameSnapshot {
      const { state, possessions, spaceId, earned, senses } = current();
      return clonePlain({ ...read(), state, possessions, spaceId, earned, senses, journal });
    }
    return {
      read: () => read(),
      act,
      referee,
      undo,
      startOver,
      why,
      hint,
      wayBack: (place: string, occurrence?: number) =>
        rooms.wayBack(current().spaceId, place, occurrence),
      availableActions: () => scene().actions,
      scene() {
        const { spaceId, answer, exits, things, actions } = scene();
        const { look } = answer;
        // Public handles only: a place by its pack position, an exit by the name `move` takes.
        const place = look.ok && {
          id: `visitor-place-${policy.spaces.findIndex(({ id }) => id === spaceId)}`,
          name: look.name,
          description: look.description,
        };
        return {
          ...(place && { place }),
          exits: [...exits].map((name) => {
            const to =
              (look.ok ? look.exits.find((exit) => exit.name === name)?.destination : undefined) ??
              rooms.leadsTo(spaceId, name);
            return {
              id: name,
              name,
              description:
                to === undefined ? "You have not been this way yet." : `It leads to ${to}.`,
            };
          }),
          things,
          actions,
        };
      },
      hintCosts: () => clonePlain(costs),
      history: () =>
        journal.map((entry, index) => ({ entry: clonePlain(entry), place: places.get(index + 1) })),
      whySounds: () => clonePlain(turns.flatMap((turn) => turn.changes)),
      snapshot,
    };
  }

  let caves: ReturnType<typeof caveSessions> | undefined;
  let expeditions: ReturnType<typeof expeditionSessions> | undefined;
  function restore(history: readonly GameEvent[]): PlayableGameSession {
    if (policy.game?.expedition) {
      expeditions ??= expeditionSessions({ policy, state }, origin.spaceId);
      return caveSession(expeditions.restore(history));
    }
    if (policy.game?.cave) {
      caves ??= caveSessions({ policy, state }, origin.spaceId);
      return caveSession(caves.restore(history));
    }
    const start = history[0];
    if (start?.kind !== "started") throw new Error("Missing game start");
    const game = session(start);
    for (const entry of history) {
      switch (entry.kind) {
        case "action":
          game.act(entry.action);
          break;
        case "hint-request":
          game.hint();
          break;
        case "undo":
          game.undo();
          break;
        case "start-over":
          game.startOver();
          break;
      }
    }
    // Recompute awards and control targets; a missing or altered fact invalidates the history.
    const snapshot = game.snapshot();
    if (!bytesEqual(canonicalBytes(history), canonicalBytes(snapshot.journal)))
      throw new Error("Inconsistent game journal");
    return game;
  }

  return {
    cave(issuer: GameIssuer) {
      if (issuer !== trustedIssuer) throw new Error("Untrusted game issuer");
      return caveGames(bindCave({ policy, state }, origin.spaceId), issuer);
    },
    /** The cave's one shared board, in the private-game protocol's actions and answers. */
    sharedCave(issuer: GameIssuer) {
      if (issuer !== trustedIssuer) throw new Error("Untrusted game issuer");
      if (!policy.game?.cave) throw new Error("Expected cave rules");
      caves ??= caveSessions({ policy, state }, origin.spaceId);
      const { shared } = caves;
      // A shared board has no referee either; it refuses a referee action rather than fails.
      return (
        gameId: string,
        history?: Parameters<typeof shared>[1],
        joined?: Parameters<typeof shared>[2],
      ) => {
        const board = shared(gameId, history, joined);
        return {
          ...board,
          visitor(subject: string) {
            const visitor = board.visitor(subject);
            const off = (): GameAnswer => ({
              ...visitor.read(),
              refusal: { code: "referee-off", reason: refereeRefusals["referee-off"] },
            });
            return {
              ...visitor,
              act: (input: GameAction) => (input.kind === "referee" ? off() : visitor.act(input)),
              actLive: async (input: GameAction, choose: CaveChooser) =>
                input.kind === "referee" ? off() : visitor.actLive(input, choose),
            };
          },
        };
      };
    },
    expedition(issuer: GameIssuer) {
      if (issuer !== trustedIssuer) throw new Error("Untrusted game issuer");
      return expeditionGames(bindExpedition({ policy, state }, origin.spaceId), issuer);
    },
    start(issuer: GameIssuer): PlayableGameSession {
      if (issuer !== trustedIssuer) throw new Error("Untrusted game issuer");
      if (policy.game?.cave) {
        caves ??= caveSessions({ policy, state }, origin.spaceId);
        return caveSession(caves.start(issuer.issue()));
      }
      if (policy.game?.expedition) {
        expeditions ??= expeditionSessions({ policy, state }, origin.spaceId);
        return caveSession(expeditions.start(issuer.issue()));
      }
      return session(issuer.issue());
    },
    resume(issuer: GameIssuer, history: readonly GameEvent[]): PlayableGameSession {
      if (issuer !== trustedIssuer) throw new Error("Untrusted game issuer");
      return restore(history);
    },
    replay(history: readonly GameEvent[]): PrivateGameSnapshot {
      return restore(history).snapshot();
    },
  };
}
