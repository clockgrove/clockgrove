import { decodeOpaqueId, type ObjectId, type SpaceId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import {
  audibleStandingSounds,
  burningSpaces,
  canonicalBytes,
  decideVisitorAction,
  decideVisitorMobility,
  decideVisitorSense,
  decideVisitorUse,
  emptyVisitorSenses,
  lookAsVisitor,
  type MobilityState,
  type ObjectUse,
  replayVisitorSense,
  resolveVisitorTarget,
  type VisitorMap,
  type VisitorSenses,
  visitorInventory,
  visitorItem,
} from "@clockgrove/kernel";
import { bytesEqual } from "./canonical-decode.js";
import { SCENARIO_LIMITS } from "./scenario/document.js";
import { clonePlain } from "./scenario/support.js";

type SenseAction = Parameters<typeof decideVisitorSense>[3];

export type GameAction =
  | SenseAction
  | { readonly kind: "put"; readonly objectId: ObjectId; readonly containerId: ObjectId }
  | { readonly kind: "move"; readonly exit: string }
  | { readonly kind: "pickup" | "drop"; readonly objectId: ObjectId }
  | {
      readonly kind: "use";
      readonly toolId: ObjectId;
      readonly targetId: ObjectId;
      readonly use: ObjectUse;
    };

export type GameFact =
  | SenseAction
  | { readonly kind: "put"; readonly objectId: string; readonly containerId: string }
  | { readonly kind: "moved"; readonly spaceId: string }
  | { readonly kind: "pickup" | "drop"; readonly objectId: string }
  | { readonly kind: "use"; readonly use: ObjectUse; readonly targetId: string };

type Space = Parameters<typeof decideVisitorMobility>[0]["spaceDefinitions"][number];
export interface PrivateGameDefinition {
  readonly state: WorldState;
  readonly policy: VisitorMap & {
    readonly spaceDefinitions: readonly (Space & {
      readonly frame: { readonly frameId: string };
    })[];
  };
  readonly points?: readonly { readonly id: string; readonly when: GameFact }[];
  readonly win?: GameFact | { readonly points: readonly string[] };
}

interface Guest {
  readonly gameId: string;
  readonly guestId: string;
}

export interface GameIssuer {
  issue(): Guest;
}

export type GameEvent =
  | ({ readonly kind: "started" } & Guest)
  | { readonly kind: "action"; readonly action: GameAction; readonly event: GameFact }
  | { readonly kind: "point"; readonly id: string; readonly cause: number }
  | { readonly kind: "undo"; readonly action: number | null }
  | { readonly kind: "start-over" };

interface Turn extends MobilityState {
  readonly senses: VisitorSenses;
  readonly found: readonly { readonly id: ObjectId; readonly name: string }[];
  readonly spaceId: SpaceId;
  readonly earned: readonly {
    readonly id: string;
    readonly cause: number;
    readonly event: GameFact;
  }[];
  readonly outcome: "playing" | "won";
  readonly action: number;
}

type Refusal = { readonly code: string; readonly reason: string };

export interface GameAnswer extends Guest {
  readonly found: Turn["found"];
  readonly sounds: readonly string[];
  readonly turn: number;
  readonly score: number;
  readonly outcome: Turn["outcome"];
  readonly look: ReturnType<typeof lookAsVisitor>;
  readonly inventory: readonly ObjectId[];
  readonly refusal?: Refusal;
}

interface GameSnapshot extends GameAnswer, MobilityState {
  readonly spaceId: SpaceId;
  readonly earned: Turn["earned"];
  readonly journal: GameEvent[];
}

function matches(pattern: GameFact, event: GameFact) {
  switch (pattern.kind) {
    case "moved":
      return event.kind === "moved" && pattern.spaceId === event.spaceId;
    case "listen":
    case "touch":
      return event.kind === pattern.kind;
    case "light":
    case "extinguish":
      return event.kind === pattern.kind && event.target === pattern.target;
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
    default:
      return pattern.kind === event.kind && pattern.objectId === event.objectId;
  }
}

/** Bind a validated pack and its seeded state once. Only the embedding game holds the issuer. */
export function createPrivateGameWorld(
  definition: PrivateGameDefinition,
  trustedIssuer: GameIssuer,
) {
  const { policy, state, points = [], win } = clonePlain(definition);
  const ids = new Set(points.map((point) => point.id));
  if (
    ids.size !== points.length ||
    ids.has("") ||
    (win && "points" in win && (!win.points.length || win.points.some((id) => !ids.has(id))))
  )
    throw new Error("Invalid game points");
  const join = decideVisitorAction(policy, null, { kind: "join" });
  if (!join.ok) throw new Error(join.reason);
  const origin: Turn = {
    spaceId: join.spaceId,
    state,
    senses: emptyVisitorSenses,
    found: [],
    possessions: [],
    earned: [],
    outcome: "playing",
    action: 0,
  };

  function session({ gameId, guestId }: Guest) {
    const personaId = decodeOpaqueId(guestId, "WorldPersonaId");
    decodeOpaqueId(gameId, "GameId");
    const journal: GameEvent[] = [{ kind: "started", gameId, guestId }];
    // Kernel transitions replace state, so prior turns can share unchanged entities.
    const turns = [origin];
    const current = () => turns[turns.length - 1]!;
    function read(refusal?: Refusal): GameAnswer {
      const { spaceId, state, possessions, outcome, earned, senses, found } = current();
      const observer = { personaId, senses };
      return clonePlain({
        gameId,
        guestId,
        turn: turns.length - 1,
        score: earned.length,
        outcome,
        look: lookAsVisitor(policy, spaceId, state, possessions, observer),
        found,
        sounds: audibleStandingSounds(policy, spaceId, new Set(burningSpaces(state, senses))),
        inventory: visitorInventory(possessions, personaId).map((id) => {
          const item = policy.entities.find((entity) => entity.id === id);
          return visitorItem(policy, observer, item!, false)!.id;
        }),
        ...(refusal ? { refusal: { code: refusal.code, reason: refusal.reason } } : {}),
      });
    }
    function act(input: GameAction) {
      const before = current();
      if (before.outcome === "won")
        return read({ code: "won", reason: "Undo or start over to play again." });
      if (turns.length > SCENARIO_LIMITS.steps)
        return read({ code: "turn-limit", reason: "Undo or start over to continue." });
      const { kind } = input;
      let action: GameAction;
      const visitor = {
        personaId,
        spaceId: before.spaceId,
        senses: before.senses,
        roles: ["visitor"],
        presentPersonas: [],
      };
      const resolve = (target: string) => resolveVisitorTarget(policy, before, visitor, target);
      let { spaceId, state, possessions, senses } = before;
      let found: Turn["found"] = [];
      let event: GameFact;
      switch (kind) {
        case "move": {
          action = { kind, exit: input.exit };
          const route = decideVisitorAction(policy, spaceId, action, { ...visitor, state });
          if (!route.ok) return read(route);
          spaceId = route.spaceId;
          if (visitorInventory(possessions, personaId).length) {
            const space = policy.spaceDefinitions.find((space) => space.id === spaceId);
            if (!space) throw new Error("Missing destination frame");
            const crossing = decideVisitorMobility(policy, before, visitor, {
              kind: "crossSpace",
              spaceId,
              frameId: decodeOpaqueId(space.frame.frameId, "SpatialFrameId"),
            });
            if (!crossing.ok) return read(crossing);
            ({ state, possessions } = crossing);
          }
          if (route.transition?.kind === "moved")
            senses = replayVisitorSense(senses, { ...route.transition, personaId });
          event = { kind: "moved", spaceId };
          break;
        }
        case "light":
        case "extinguish":
        case "listen":
        case "touch": {
          action =
            kind === "light" || kind === "extinguish" ? { kind, target: input.target } : { kind };
          const result = decideVisitorSense(policy, before, visitor, action);
          if (!result.ok) return read(result);
          for (const fact of result.facts) senses = replayVisitorSense(senses, fact);
          found = result.found;
          event = action;
          break;
        }
        case "put":
        case "pickup":
        case "drop": {
          const object = resolve(input.objectId);
          if (!object.ok) return read(object);
          let mobility: Parameters<typeof decideVisitorMobility>[3];
          if (kind === "put") {
            const container = resolve(input.containerId);
            if (!container.ok) return read(container);
            action = { kind, objectId: input.objectId, containerId: input.containerId };
            mobility = {
              kind: "placeInContainer",
              objectId: object.objectId,
              containerId: container.objectId,
            };
          } else {
            action = { kind, objectId: input.objectId };
            mobility = { kind, objectId: object.objectId };
          }
          const result = decideVisitorMobility(policy, before, visitor, mobility);
          if (!result.ok) return read(result);
          ({ state, possessions } = result);
          event = action;
          break;
        }
        case "use": {
          const tool = resolve(input.toolId);
          if (!tool.ok) return read(tool);
          const target = resolve(input.targetId);
          if (!target.ok) return read(target);
          action = { kind, toolId: input.toolId, targetId: input.targetId, use: input.use };
          const result = decideVisitorUse(policy, before, visitor, {
            toolId: tool.objectId,
            targetId: target.objectId,
            use: input.use,
          });
          if (!result.ok) return read(result);
          state = result.state;
          event = { kind: "use", targetId: action.targetId, use: action.use };
          break;
        }
        default:
          throw new Error("Unknown game action");
      }
      const cause = journal.push({ kind: "action", action, event });
      const earned = [...before.earned];
      for (const { id, when } of points) {
        if (matches(when, event) && !earned.some((point) => point.id === id)) {
          journal.push({ kind: "point", id, cause });
          earned.push({ id, cause, event });
        }
      }
      const won =
        win &&
        ("points" in win
          ? win.points.every((id) => earned.some((point) => point.id === id))
          : matches(win, event));
      turns.push({
        action: cause,
        senses,
        found,
        state,
        possessions,
        spaceId,
        earned,
        outcome: won ? "won" : "playing",
      });
      return read();
    }
    function undo() {
      const removed = turns.length > 1 ? turns.pop() : undefined;
      journal.push({ kind: "undo", action: removed?.action ?? null });
      return read();
    }
    function startOver() {
      turns.length = 1;
      journal.push({ kind: "start-over" });
      return read();
    }
    function snapshot(): GameSnapshot {
      const { state, possessions, spaceId, earned } = current();
      return clonePlain({ ...read(), state, possessions, spaceId, earned, journal });
    }
    return {
      read: () => read(),
      act,
      undo,
      startOver,
      why: () => clonePlain(current().earned),
      snapshot,
    };
  }

  function restore(history: readonly GameEvent[]) {
    const start = history[0];
    if (start?.kind !== "started") throw new Error("Missing game start");
    const game = session(start);
    for (const entry of history) {
      switch (entry.kind) {
        case "action":
          game.act(entry.action);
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
    start(issuer: GameIssuer) {
      if (issuer !== trustedIssuer) throw new Error("Untrusted game issuer");
      return session(issuer.issue());
    },
    resume(issuer: GameIssuer, history: readonly GameEvent[]) {
      if (issuer !== trustedIssuer) throw new Error("Untrusted game issuer");
      return restore(history);
    },
    replay(history: readonly GameEvent[]) {
      return restore(history).snapshot();
    },
  };
}
