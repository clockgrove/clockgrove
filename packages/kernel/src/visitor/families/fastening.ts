import {
  canBraceAt,
  isBorne,
  materialRules,
  type WorldEntity,
  type WorldState,
  withInside,
} from "@clockgrove/domain";
import { canBar } from "../../breakage.js";
import { ashReason, isAsh, usableCondition, usableProperty } from "../ash.js";
import { substance } from "../damage-matter.js";
import type { VisitorFamily } from "../family.js";
import {
  afterBar,
  anotherCanForce,
  type Bar,
  type Brace,
  carriedKey,
  changeFastening,
  type FasteningCondition,
  type FasteningHold,
  forceFastening,
  holdsFast,
  livingDoor,
  openingClue,
  push,
  refusalWords,
  thingFasteningHold,
  withFastenings,
} from "../fastenings.js";
import { visitorDark } from "../light.js";
import { type CarryingMap, usableFact } from "../loads.js";
import { consentDenial } from "../owning.js";
import {
  archetype,
  carriesUsable,
  ceilingOf,
  type InstalledMap,
  type MobilityState,
  resolve,
} from "../possessions.js";
import {
  closedAround,
  type Here,
  holdView,
  resolveVisitorTarget,
  tieReach,
  unknown,
  visitorInView,
} from "../reach.js";
import { gapAt } from "../spans.js";
import { visitorItemById } from "../things.js";
import { decideVisitorAction, fasteningAttempts, fasteningSense, heldWords } from "../ways.js";

declare module "../family.js" {
  interface VisitorFamilies {
    fastening: true;
  }
}
export const fasteningFamily: VisitorFamily<"fastening"> = {
  id: "fastening",
  lengths: { fasten: 10_000, unfasten: 10_000, bar: 10_000, brace: 10_000, force: 60_000 },
};

export type FasteningAct =
  | { kind: "fasten"; target: string; word?: string }
  | { kind: "unfasten"; target: string }
  | { kind: "force"; target: string; toolId?: string }
  | { kind: "bar"; objectId: string; targetId: string }
  | { kind: "brace"; objectId: string; exit: string };

export interface FasteningChange {
  readonly toolId?: string;
  readonly exit?: string;
  readonly forceEvent?: string;
  readonly latch?: { readonly id: string; readonly condition: FasteningCondition };
  readonly bar?: Bar;
  readonly tipped?: Brace;
  readonly displaced?: readonly string[];
}

/** Apply only the effects of the recorded try, without consulting the pack again. */
export function afterFastening(state: WorldState, change: FasteningChange): WorldState {
  const { latch, displaced, tipped } = change;
  if (change.bar) state = afterBar(state, change.bar);
  if (!latch && !displaced?.length && !tipped) return state;
  const { latches = {}, braces = [] } = state.fastenings ?? {};
  const removed = new Set(displaced);
  return {
    ...state,
    fastenings: {
      ...state.fastenings,
      ...(latch &&
        change.forceEvent && {
          forceEvents: { ...state.fastenings?.forceEvents, [latch.id]: change.forceEvent },
        }),
      latches: latch ? { ...latches, [latch.id]: latch.condition } : latches,
      braces: [...braces.filter((b) => !removed.has(b.objectId)), ...(tipped ? [tipped] : [])],
    },
  };
}

const no = (code: string, reason: string) => ({ ok: false, code, reason }) as const;

/** A loose thing can play only one part in a hold at a time. */
export function barRoles(
  policy: CarryingMap,
  state: WorldState,
  thing: WorldEntity,
  held: boolean,
) {
  const id = thing.objectId;
  const condition = usableCondition(state, thing);
  if (
    isAsh(state, id) ||
    condition?.broken ||
    condition?.consumed ||
    state.fastenings?.braces.some((b) => b.objectId === id) ||
    state.fastenings?.bars?.some((b) => b.objectId === id || b.targetId === id) ||
    (!held && !canBraceAt(state, id, thing.spaceId))
  )
    return;
  const matter = substance(policy, thing);
  return {
    board: !!matter && matter.step !== "broken" && canBar(matter, policy.amounts),
    target:
      !held &&
      (!!policy.mobility?.archetypes.find((a) => a.id === archetype(thing))?.container ||
        (!condition?.opened &&
          usableProperty(state, visitorItemById(policy, id), "targetUses")?.includes("open"))),
  };
}

function pryTool(state: WorldState, policy: CarryingMap, id: string) {
  return usableProperty(state, visitorItemById(policy, id), "toolUses")?.includes("pry") === true;
}

/** Blind attempts reveal no hold. In sight an ordinary push can meet resistance,
 * but a brace on this side has to be lifted with a tool. */
export function* fasteningOptions<T extends { id: string; objectId: string }>(
  policy: CarryingMap,
  current: MobilityState,
  visitor: Here,
  target: string,
  hold: FasteningHold | undefined,
  lit: boolean,
  tools: readonly T[],
) {
  const blind = fasteningSense(policy, lit) === "touch";
  const attempts = fasteningAttempts(policy, lit, hold);
  for (const kind of attempts) {
    const action = { kind, target };
    if (kind !== "force" || blind || decideFastening(policy, current, visitor, action).ok)
      yield { action, tool: undefined };
  }
  if (!tools.length || !fasteningAttempts(policy, lit, hold, true).includes("force")) return;
  for (const tool of tools) {
    if (!pryTool(current.state, policy, tool.objectId)) continue;
    const action = { kind: "force", target, toolId: tool.id } as const;
    if (!blind) {
      const decision = decideFastening(policy, current, visitor, action);
      if (!decision.ok || (hold?.own.length && decision.outcome !== "forced")) continue;
    }
    yield { action, tool };
  }
}

export function decideFastening(
  policy: CarryingMap,
  current: MobilityState,
  visitor: Here,
  action: FasteningAct,
  authority?: {
    readonly roles: readonly string[];
    readonly spaceDefinitions: InstalledMap["spaceDefinitions"];
  },
) {
  const { state, possessions } = current;
  const { spaceId, personaId } = visitor;
  if (action.kind === "bar") {
    if (!fasteningSense(policy, !visitorDark(policy, spaceId, state, visitor.senses)))
      return no("unavailable", "You cannot set that in place.");
    const board = resolveVisitorTarget(policy, current, visitor, action.objectId);
    if (!board.ok) return board === unknown ? no("unavailable", "That is out of reach.") : board;
    const target = resolveVisitorTarget(policy, current, visitor, action.targetId);
    if (!target.ok)
      return target === unknown ? no("unavailable", "The target is out of reach.") : target;
    const objectId = board.objectId,
      targetId = target.objectId;
    const local = visitorInView(policy, current, visitor, spaceId);
    const source = local?.get(objectId),
      dest = local?.get(targetId);
    if (!source || !dest) return no("unavailable", "That is out of reach.");
    if (isBorne(state, objectId) || isBorne(state, targetId))
      return no("unavailable", "That is out of reach.");
    if (!source.loose) return no("unavailable", "That is inside something. Take it out first.");
    if (!dest.loose) return no("unavailable", "The target is inside something. Take it out first.");
    if (objectId === targetId) return no("unavailable", "You cannot bar a thing with itself.");
    if (isAsh(state, objectId) || isAsh(state, targetId)) return no("unavailable", ashReason);
    const roles = barRoles(policy, state, source.entity, source.held);
    if (!roles?.board) {
      const matter = substance(policy, source.entity);
      if (!roles || matter?.step === "broken")
        return no("unavailable", "That cannot be set in place.");
      if (matter && !materialRules(matter.material, policy.amounts).rigid)
        return no("unavailable", "That is too soft to serve as a bar.");
      return no("unavailable", "That is too small to serve as a bar.");
    }
    if (!barRoles(policy, state, dest.entity, dest.held)?.target)
      return no("unavailable", "There is nothing there to bar.");
    const denied = consentDenial(policy, state, visitor, [objectId, targetId]);
    if (denied) return denied;
    const bar = { objectId, targetId, spaceId };
    return {
      ok: true,
      change: { bar },
      outcome: "barred",
      dropBar: source.held ? bar : undefined,
    } as const;
  }
  const target = action.kind === "brace" ? action.exit : action.target;
  const door = livingDoor(policy, state, spaceId, target);
  const dark = visitorDark(policy, spaceId, state, visitor.senses);
  const found =
    door || action.kind === "brace"
      ? undefined
      : resolveVisitorTarget(policy, current, visitor, target);
  if (door || action.kind === "brace" || (dark && found && !found.ok)) {
    const way = decideVisitorAction(
      policy,
      spaceId,
      { kind: "move", exit: target },
      { ...visitor, state },
    );
    if (!way.ok && way.code !== "fastened") return way;
  }
  const carries = carriesUsable(current, personaId);
  if (action.kind === "brace") {
    const found = resolveVisitorTarget(policy, current, visitor, action.objectId);
    if (!found.ok) return found;
    const id = found.objectId;
    if (isAsh(state, id)) return no("unavailable", ashReason);
    if (policy.carrying && usableFact(state, policy, id, "propulsion")) {
      const contents = new Set(withInside(state, id));
      const denied = consentDenial(policy, state, visitor, contents);
      if (denied) return denied;
      if (!carries(id)) {
        const root = state.entities.find((e) => e.objectId === id);
        if (
          !root ||
          root.spaceId !== spaceId ||
          root.containment?.kind !== "object" ||
          root.containment.containerId ||
          root.heldBy ||
          possessions.some((item) => item.objectId === id) ||
          isBorne(state, id) ||
          !visitorInView(policy, current, visitor, spaceId)?.has(id) ||
          state.fastenings?.bars?.some((b) => b.objectId === id || b.targetId === id) ||
          state.fastenings?.braces.some((brace) => brace.objectId === id)
        )
          return no("unavailable", "Set the carrier down here before tipping it.");
        if (!authority)
          return no("policy-denied", "Cannot establish permission to tip the carrier.");
        const map = withFastenings(
          { ...policy, spaceDefinitions: authority.spaceDefinitions },
          state,
        );
        const tie = map.mobility?.ties?.find(
          ({ objectId, to }) => contents.has(objectId) !== contents.has(to),
        );
        if (tie)
          return no(
            "fastened",
            holdView(policy, current, visitor).tie(
              tie,
              contents.has(tie.to) ? tie.to : tie.objectId,
            ),
          );
        const moving = state.entities.filter((item) => contents.has(item.objectId));
        if (
          moving.some(
            (item) =>
              ceilingOf(map, item.archetypeId) === "anchored" ||
              item.movement?.status === "active" ||
              usableCondition(state, item)?.broken,
          )
        )
          return no("unavailable", "The carrier or its load cannot be tipped.");
        const { denial } = resolve(
          map,
          { ...visitor, roles: authority.roles },
          { kind: "pickup", objectId: id },
          moving,
        );
        if (denial) return no("policy-denied", denial);
        return {
          ok: true,
          change: { tipped: { objectId: id, spaceId, exit: target } },
          outcome: "tipped",
        } as const;
      }
    }
    if (!carries(found.objectId))
      return no("not-held", "You can set only something you carry against a door.");
    const spanMm = usableFact(state, policy, id, "spanMm");
    const bears = usableFact(state, policy, id, "bears");
    const support =
      typeof spanMm === "number" &&
      typeof bears === "number" &&
      !usableFact(state, policy, id, "propulsion") &&
      gapAt(policy, spaceId, target)
        ? { spanMm, bears }
        : undefined;
    return {
      ok: true,
      brace: { objectId: found.objectId, spaceId, exit: target, support },
    } as const;
  }
  const sensing = fasteningSense(policy, !dark);
  if (!sensing) return no("unavailable", "You cannot tell what holds that shut.");
  if (found && !found.ok) return found;
  const id = found?.objectId;
  if (id && isAsh(state, id)) return no("unavailable", ashReason);
  const hold =
    door ??
    (id === undefined
      ? undefined
      : thingFasteningHold(policy.fastenings ?? [], state.fastenings ?? {}, id, state));
  const view = holdView(policy, current, visitor);
  const barred = id && view.barWords(id);
  if (barred && (!hold || !holdsFast(hold)) && action.kind !== "fasten")
    return no("fastened", barred);
  if (!hold) return no("not-fastened", "Nothing holds that shut.");
  const explanation = (pry = false) => {
    if (door) return heldWords(policy, spaceId, target, { ...visitor, state, possessions });
    const fastening = hold.fastening!;
    const words = refusalWords({
      fastening,
      fastened: true,
      subject: "it",
      ...(fastening.to && { to: view.name(fastening.to) }),
      braces: [],
      attempt: { inside: true, carries },
      sensing,
      push: push(policy.facts, pry),
      holds: fastening.withstands,
    });
    return barred ? `${words} ${barred}` : words;
  };
  if (action.kind === "force") {
    if (!holdsFast(hold)) return no("not-fastened", "Nothing holds that shut.");
    let toolId: string | undefined;
    let pry = false;
    if (action.toolId !== undefined) {
      const tool = resolveVisitorTarget(policy, current, visitor, action.toolId);
      if (!tool.ok) return tool;
      if (isAsh(state, tool.objectId)) return no("unavailable", ashReason);
      if (!carries(tool.objectId)) return no("not-held", "You are not carrying that.");
      toolId = tool.objectId;
      pry = pryTool(state, policy, tool.objectId);
    }
    const denied = consentDenial(policy, state, visitor, [
      ...(id ? [id] : []),
      ...hold.own.map((b) => b.objectId),
      ...hold.far.map((b) => b.objectId),
    ]);
    if (denied) return denied;
    // A pry tool can lift floor covers from above as well as push them from below.
    const covers =
      pry && door
        ? policy.spaces
            .find((room) => room.id === spaceId)
            ?.exits.find((exit) => exit.name === target)?.way?.covers
        : undefined;
    const lifted = hold.own.filter((b) => covers?.includes(b.objectId));
    const resistance = lifted.length
      ? {
          ...hold,
          own: hold.own.filter((b) => !lifted.includes(b)),
          far: [...hold.far, ...lifted],
        }
      : hold;
    const result = forceFastening(resistance, policy.facts ?? [], pry);
    const stronger = !result.ok && anotherCanForce(policy, hold, pry);
    const change: FasteningChange = result.ok
      ? {
          ...(result.fasteningId && { latch: { id: result.fasteningId, condition: "broken" } }),
          displaced: result.displaced.map((b) => b.objectId),
        }
      : {};
    return {
      ok: true,
      change: { ...change, ...(door && { exit: target }), ...(toolId && { toolId }) },
      // Without a latch change the act would otherwise leave no record of which thing held.
      ...(id && !change.latch && { targetId: id }),
      outcome: result.ok ? "forced" : "held",
      ...(!result.ok && {
        explanation: stronger
          ? explanation(pry) + " A stronger person could force it."
          : explanation(pry),
      }),
    } as const;
  }
  const liesHere = tieReach(policy, current, visitor);
  let obstruction: string | undefined;
  const result = changeFastening(hold, action.kind, {
    carries,
    ...(action.kind === "fasten" && action.word !== undefined && { word: action.word }),
    liesHere(key) {
      if (liesHere(key)) return true;
      obstruction = closedAround(policy, current, visitor, key);
      return false;
    },
  });
  if (!result.ok) {
    if (result.code === "broken") return no(result.code, "It is broken.");
    if (result.code === "apart")
      return no(result.code, obstruction || "Both ends must lie here first.");
    if (hold.condition === "fastened") return no(result.code, explanation());
    if (hold.fastening && action.kind === "fasten")
      return no(result.code, openingClue(hold.fastening, sensing, hold.inside));
    if (holdsFast(hold)) return no(result.code, explanation());
    return no(result.code, hold.fastening ? "It is already open." : "Nothing holds that shut.");
  }
  if (action.kind === "fasten" && id) {
    const denied = consentDenial(policy, state, visitor, [
      id,
      ...(hold.fastening?.to ? [hold.fastening.to] : []),
    ]);
    if (denied) return denied;
  }
  const toolId = result.by === "key" && hold.fastening && carriedKey(hold.fastening, carries);
  return {
    ok: true,
    change: {
      latch: { id: result.fasteningId, condition: result.condition },
      ...(toolId && { toolId }),
    },
    outcome: result.condition,
  } as const;
}
