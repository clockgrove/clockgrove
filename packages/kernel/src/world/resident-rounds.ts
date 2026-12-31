import { decodeOpaqueId, type ObjectId, type SimTimeMs, type SpaceId } from "@clockgrove/contracts";
import {
  characterHolder,
  isCharacter,
  openExchanges,
  passedAlong,
  type WorldEvent,
  type WorldState,
  workResident,
} from "@clockgrove/domain";
import { isContradicted } from "../cognition/beliefs.js";
import { createDeterministicIdSource } from "../deterministic-id.js";
import { withAmounts } from "../visitor/amounts.js";
import { visitorsOf } from "../visitor/bodies.js";
import {
  actingAs,
  busyWith,
  heldByCharacter,
  promisedDenial,
  residentSenses,
} from "../visitor/characters.js";
import { type DamageEffects, decideDamage, moveWithDamage } from "../visitor/damage.js";
import type { ResidentRound } from "../visitor/declarations/residentRounds.js";
import { wayBetween } from "../visitor/families.list.js";
import { tiredDenial, workDone } from "../visitor/know-how.js";
import { bearingDenial } from "../visitor/lifts.js";
import { visitorDark } from "../visitor/light.js";
import { bodyKind } from "../visitor/loads.js";
import { withOwners } from "../visitor/owning.js";
import type { InstalledMap, MobilityAction } from "../visitor/possessions.js";
import { visitorTargetDenial } from "../visitor/reach.js";
import { decideVisitorAction } from "../visitor/ways.js";
import { guardedTaking, handlingAudience, residentUses } from "../visitor/witnesses.js";
import { roundDeadline } from "./idle.js";
import type { WorldContext, WorldKernelInput, WorldKernelResult } from "./input.js";
import { MAX_TIME } from "./limits.js";
import { harmsAnother, sharedWorld } from "./ownership.js";
import { characterWalk, screenedByCover } from "./pursuit.js";

interface Due {
  actorId: ObjectId;
  round: ResidentRound | undefined;
  index: number;
  completedLap: boolean;
  retry: boolean;
  at: SimTimeMs;
}
export function scheduledRoundAt(
  state: WorldState,
  actorId: ObjectId,
  round: ResidentRound | undefined,
  cursor: NonNullable<WorldState["residentRounds"]>[number] | undefined,
) {
  const site = round?.learnFromDrops
    ? state.entities.find((entity) => entity.objectId === actorId)?.dropSite
    : undefined;
  if (round?.learnFromDrops && (site?.spaceId !== round.startSpaceId || !site.learnedAt))
    return undefined;
  return cursor
    ? roundDeadline(cursor)
    : round && BigInt(round.intervalMs) + BigInt(site?.learnedAt ?? 0);
}

export function nextRound(
  state: WorldState,
  map: InstalledMap | undefined,
  through: bigint,
  busy: (id: string) => boolean,
  blocked: ReadonlyMap<ObjectId, { at: bigint; revision: bigint }>,
  settledThrough: bigint,
) {
  let due: Due | undefined;
  if (!map?.residentRounds && !state.residentRounds?.length) return;
  const cursors = new Map(state.residentRounds?.map((row) => [row.actorId, row]));
  const rounds = new Map<ObjectId, ResidentRound | undefined>(
    map?.residentRounds?.map((round) => [round.actorId as ObjectId, round]),
  );
  // Stored deadlines still wake the place after an itinerary is removed.
  for (const id of cursors.keys()) if (!rounds.has(id)) rounds.set(id, undefined);
  for (const [actorId, round] of rounds) {
    const cursor = cursors.get(actorId);
    let at = scheduledRoundAt(state, actorId, round, cursor);
    if (at == null || at > through) continue;
    const last = blocked.get(actorId);
    if (last?.revision === state.revision) continue;
    // The first refusal anchors the retry cadence. Skip intervals in which nothing changed.
    if (round && cursor?.retryAt !== undefined) {
      const interval = BigInt(round.intervalMs);
      if (last) at = last.at + interval;
      // Never replay the last completed tick when a later command unblocks the way.
      const earliest =
        state.simulationTime > settledThrough ? state.simulationTime : settledThrough + 1n;
      if (at < earliest) at += ((earliest - at + interval - 1n) / interval) * interval;
      if (at > through) continue;
    }
    if (!cursor && !state.entities.some((e) => e.objectId === actorId)) continue;
    if (round?.steps[cursor?.index ?? 0] && busy(actorId)) continue;
    const time = (at < state.simulationTime ? state.simulationTime : at) as SimTimeMs;
    if (!due || time < due.at || (time === due.at && actorId < due.actorId))
      due = {
        actorId,
        round,
        index: cursor?.index ?? 0,
        retry: cursor?.retryAt !== undefined,
        completedLap: !!cursor?.completedLap,
        at: time,
      };
  }
  return due;
}

type Effect = Pick<
  Extract<
    WorldEvent,
    {
      type:
        | "person.worked"
        | "resident.stepped"
        | "resident.took"
        | "resident.dropped"
        | "resident.gave";
    }
  >,
  "type" | "payload"
>;
function meetingPlace(
  map: InstalledMap,
  beliefs: WorldKernelInput["planBeliefs"],
  round: ResidentRound,
  at: SimTimeMs,
) {
  if (!beliefs || round.attendAtConfidence === undefined) return;
  let first: { at: number; placeId: string; beliefId: string } | undefined;
  for (const belief of beliefs) {
    const { plan, beliefId } = belief;
    if (
      belief.provenance.ownerActorId !== round.actorId ||
      plan?.status !== "planned" ||
      plan.at < at ||
      !map.spaces.some((room) => room.id === plan.placeId) ||
      belief.simulationTime > at ||
      belief.confidence < round.attendAtConfidence ||
      belief.status === "superseded" ||
      isContradicted(belief)
    )
      continue;
    if (!first || plan.at < first.at || (plan.at === first.at && beliefId < first.beliefId))
      first = { at: plan.at, placeId: plan.placeId, beliefId };
  }
  return first?.placeId;
}

function attempt(
  context: WorldContext,
  state: WorldState,
  map: InstalledMap,
  round: ResidentRound,
  { index, completedLap }: Due,
  schedules: WorldKernelInput["schedules"],
  mover: string | undefined,
) {
  const step = round.steps[index];
  if (!step) return;
  const actor = state.entities.find((e) => e.objectId === round.actorId);
  if (
    !isCharacter(actor) ||
    actor.objectId === mover ||
    actor.heldBy ||
    actor.containment?.containerId ||
    actor.useCondition?.lead ||
    busyWith(actor) ||
    promisedDenial(map, state, actor.objectId) ||
    bearingDenial(map, state, actor.objectId) ||
    openExchanges(state).some((e) => e.actorId === actor.objectId)
  )
    return;
  const { objectId: actorId, spaceId } = actor;
  map = { ...map, ...withAmounts(map, context.input.pack.pack.policy.amounts, state) };
  const visitors = visitorsOf(state);
  const { self, theirs } = actingAs({ state, possessions: visitors.held() }, actorId);
  if (visitors.held().some(({ holder }) => holder.kind === "persona" && holder.personaId === self))
    return;
  // Direct custody is evidence for this walker alone, even in the dark.
  const known = residentSenses(state, actorId, self, visitors.burning());
  const senses = {
    ...known,
    discoveries: [
      ...known.discoveries,
      ...heldByCharacter(visitors.held(), actorId).map((objectId) => ({
        kind: "discovered" as const,
        personaId: self,
        objectId,
      })),
    ],
  };
  // Only completed crossings can be remembered. A blocked walk never advances the index.
  let room = round.startSpaceId;
  let expected = room;
  const crossings = [];
  for (const [i, previous] of round.steps.entries()) {
    if (i === index) {
      expected = room;
      if (!completedLap) break;
    }
    if (previous.kind !== "go") continue;
    const to = map.spaces
      .find((r) => r.id === room)
      ?.exits.find((e) => e.name === previous.exit)?.to;
    if (!to) return;
    crossings.push({
      kind: "moved" as const,
      personaId: self,
      fromSpaceId: room as SpaceId,
      spaceId: to as SpaceId,
      exit: previous.exit,
    });
    room = to;
  }
  // Neither a detour nor the walk back consumes the pending step.
  const meeting = meetingPlace(map, context.input.planBeliefs, round, state.simulationTime);
  const wait = meeting === undefined ? undefined : { moves: [], actions: [], keepStep: true };
  if (meeting !== undefined && meeting === spaceId) return wait;
  const keepStep = meeting !== undefined || spaceId !== expected;
  if (keepStep || step.kind === "go") {
    const held = heldByCharacter(visitors.held(), actorId);
    const exit = keepStep
      ? wayBetween(map, state, actor, held, spaceId, meeting ?? expected, true)?.[0]?.exit
      : map.spaces
          .find((room) => room.id === spaceId)
          ?.exits.find((e) => step.kind === "go" && e.name === step.exit);
    if (
      !exit ||
      !decideVisitorAction(
        map,
        spaceId,
        { kind: "move", exit: exit.name },
        {
          personaId: self,
          senses: { ...senses, crossings },
          state,
          possessions: theirs.possessions,
        },
      ).ok
    )
      return wait;
    const walk = characterWalk(context, state, schedules, actor, map, exit.to, exit.name);
    return walk?.events.length
      ? { moves: walk.events, actions: [], mutations: walk.scheduleMutations, keepStep }
      : wait;
  }
  const person = characterHolder(actorId);
  const wellbeing = context.input.pack.pack.policy.wellbeing;
  const visitor = {
    ...(map.playerNeeds?.harmSteps &&
      wellbeing && {
        contact: { actor: { objectId: actorId }, criticalHealth: wellbeing.criticalHealth },
      }),
    personaId: self,
    asked: { by: self, body: bodyKind(actor) },
    together: [person],
    resident: true,
    roles: [],
    presentPersonas: [],
    spaceId: spaceId as SpaceId,
    senses,
  };
  const shared = sharedWorld(state);
  const policy = withOwners(map, context.input.pack.pack.policy.ownership, shared);
  const actions: Effect[] = [];
  let current = theirs;
  const causeId = () =>
    createDeterministicIdSource({
      ...context.input.ids.seed,
      eventIndex: Number(state.revision) + actions.length,
    }).next("EventId");
  function recorded({ changes, harm, ...effects }: DamageEffects) {
    const perception = context.input.search?.perception;
    const seen =
      perception && harm?.changes.some((c) => "objectId" in c.target && c.spaceId === spaceId)
        ? new Set(
            handlingAudience(state, visitor.spaceId, policy, senses, perception, actorId).seen,
          )
        : undefined;
    return {
      damage: {
        ...effects,
        ...(harm && {
          harm: {
            ...harm,
            changes: harm.changes.map((change) =>
              "objectId" in change.target &&
              change.spaceId === spaceId &&
              seen?.has(change.target.objectId)
                ? { ...change, recognizedActor: true as const }
                : change,
            ),
          },
        }),
        changes: changes.map(({ cause: _, personaId: _persona, ...change }) => change),
      },
    };
  }
  const canSee = () =>
    residentUses(policy, actor, "sight") && !visitorDark(policy, visitor.spaceId, state, senses);
  if (step.kind === "inspect") {
    if (!canSee()) return;
    const gesture =
      round.learnFromDrops && spaceId === round.startSpaceId
        ? ("habit" as const)
        : ("inspect" as const);
    return { moves: [], actions, contact: { gesture } };
  }
  if (step.kind === "strike") {
    if (!visitor.contact || tiredDenial(policy, state, person)) return;
    if (!canSee()) return;
    const toolId = step.objectId as ObjectId;
    const targetId = step.targetId as ObjectId | undefined;
    if (
      targetId &&
      (!isCharacter(state.entities.find((e) => e.objectId === targetId)) || targetId === actorId)
    )
      return;
    const player =
      !targetId &&
      state.visitors?.find(
        (b) =>
          b.spaceId === spaceId && !b.needs?.diedBy && !screenedByCover(state, spaceId, b.coverId),
      );
    const action = targetId
      ? { kind: "hit" as const, toolId, targetId }
      : player
        ? { kind: "strike" as const, toolId, targetId: player.personaId }
        : undefined;
    if (!action) return;
    const hit = decideDamage(policy, current, visitor, action, causeId());
    return {
      moves: [],
      actions,
      contact: hit.ok ? recorded(hit.effects) : { refusal: hit.reason },
    };
  }
  let refusal: string | undefined;
  const missed = () => {
    const thing = state.entities.find((e) => e.objectId === step.objectId);
    if (
      (step.kind === "take" || step.kind === "swap") &&
      thing?.spaceId === spaceId &&
      !thing.heldBy &&
      !thing.containment?.containerId &&
      canSee() &&
      !visitorTargetDenial(policy, state, visitor.spaceId, thing.objectId, visitor)
    ) {
      const gesture =
        step.kind === "swap" && !actions.length
          ? ("no-offer" as const)
          : thing.leftOnDeparture
            ? ("reserved" as const)
            : ("cannot-lift" as const);
      return { moves: [], actions: [], contact: { gesture, ...(refusal && { refusal }) } };
    }
    return refusal ? { moves: [], actions: [], contact: { refusal } } : undefined;
  };
  function tryAct(action: MobilityAction) {
    const cause = visitor.contact
      ? causeId()
      : decodeOpaqueId(
          "round-" + actorId + "-" + state.simulationTime + "-" + action.kind,
          "EventId",
        );
    const { movement, damage } = moveWithDamage(policy, current, visitor, action, cause);
    if (damage && !damage.ok) {
      if (visitor.contact && damage.code === "no-harm") refusal = damage.reason;
      return;
    }
    if (!movement.ok) return;
    current = damage ?? movement;
    if (
      !damage ||
      (!damage.effects.harm && !damage.changes.length && damage.state.structure === state.structure)
    )
      return {};
    return recorded(damage.effects);
  }
  const objectId = step.objectId as ObjectId;
  // Shared rounds already check consent through the visitor map. Check before either half of a swap.
  if (
    !shared &&
    step.kind !== "drop" &&
    harmsAnother(state, context.input.pack.pack.policy, objectId, actorId)
  )
    return;
  const search = context.input.search;
  if (
    step.kind !== "drop" &&
    guardedTaking(
      state,
      map,
      context.input.pack.pack.policy.ownership,
      search?.guardsFor,
      search?.perception,
      visitor.spaceId,
      senses,
      objectId,
      { residentId: actorId },
    )
  )
    return;
  const payload = { actorId, spaceId, objectId };
  if (step.kind === "drop" || step.kind === "swap") {
    const leave = step.kind === "swap" ? (step.leaveId as ObjectId) : objectId;
    const dropped = tryAct({ kind: "drop", objectId: leave });
    if (!dropped) return missed();
    actions.push({
      type: "resident.dropped",
      payload: { ...payload, objectId: leave, ...dropped },
    });
  }
  if (step.kind === "give") {
    const recipientId = step.recipientId as ObjectId;
    if (
      visitorDark(policy, spaceId, state, senses) ||
      !tryAct({ kind: "give", objectId, recipient: characterHolder(recipientId) })
    )
      return;
    const passes = passedAlong(
      state,
      context.input.pack.pack.policy.ownership,
      objectId,
      person,
      characterHolder(recipientId),
      "gift",
    );
    actions.push({ type: "resident.gave", payload: { ...payload, recipientId, passes } });
  }
  if (step.kind === "take" || step.kind === "swap") {
    if (visitorDark(policy, spaceId, state, senses) || tiredDenial(policy, state, person)) return;
    const taken = tryAct({ kind: "pickup", objectId });
    if (!taken) return missed();
    actions.push(
      { type: "resident.took", payload: { ...payload, ...taken } },
      ...workDone(policy, state, person),
    );
  }
  return {
    moves: [],
    actions,
    ...(step.kind === "swap" && { contact: { gesture: "swap" as const } }),
  };
}

export function roundStep(
  context: WorldContext,
  state: WorldState,
  map: InstalledMap | undefined,
  due: Due,
  schedules: WorldKernelInput["schedules"],
  mover: string | undefined,
): {
  moves: WorldKernelResult["events"];
  actions: Effect[];
  blocked?: boolean;
  mutations?: WorldKernelResult["scheduleMutations"] | undefined;
} {
  const { actorId, round, index, at } = due;
  const actions: Effect[] = [];
  if (
    !map ||
    !round?.steps[index] ||
    !isCharacter(state.entities.find((e) => e.objectId === actorId))
  ) {
    actions.push({
      type: "resident.stepped",
      payload: {
        actorId,
        index,
        ...(due.completedLap && { completedLap: true as const }),
        nextAt: null,
      },
    });
    return { moves: [], actions };
  }
  const result = attempt(context, state, map, round, due, schedules, mover);
  const blocked = !result && round.steps[index]?.kind === "go";
  if (blocked && due.retry) return { moves: [], actions, blocked };
  const worker = workResident(context.input.pack.pack.policy, actorId);
  const next =
    (!result && worker) || blocked || (result && "keepStep" in result && result.keepStep)
      ? index
      : index + 1;
  const when = at + BigInt(round.intervalMs);
  if (result) actions.push(...result.actions);
  const cursor = {
    actorId,
    ...(worker && {
      steppedAt: at,
      ...(result && "keepStep" in result && result.keepStep && { rejoining: true as const }),
    }),
    ...(blocked && when <= MAX_TIME && { retryAt: when as SimTimeMs }),
    ...(result && "contact" in result && result.contact),
    index: next % round.steps.length,
    ...(round.repeat &&
      (due.completedLap || next === round.steps.length) && { completedLap: true as const }),
    nextAt:
      blocked || when > MAX_TIME || (!round.repeat && next === round.steps.length)
        ? null
        : (when as SimTimeMs),
  };
  const departure = result?.moves.find((move) => move.type === "place.departed");
  if (result && departure?.type === "place.departed") {
    const { cargo } = departure.payload;
    const residentRounds = [
      ...(cargo.residentRounds ?? []).filter((row) => row.actorId !== actorId),
      cursor,
    ];
    const roundReturn = {
      actorId,
      index,
      ...(due.completedLap && { completedLap: true as const }),
      nextAt: null,
      ...(when <= MAX_TIME && {
        retryAt: when as SimTimeMs,
        waitForPlaceId: departure.payload.toPlaceId,
      }),
    };
    const moves = result.moves.map((move) =>
      move === departure
        ? {
            ...departure,
            payload: { ...departure.payload, cargo: { ...cargo, residentRounds, roundReturn } },
          }
        : move,
    );
    return {
      moves,
      actions,
      mutations: "mutations" in result ? result.mutations : undefined,
    };
  }
  actions.push({ type: "resident.stepped", payload: cursor });
  return { moves: result?.moves ?? [], actions, blocked };
}
