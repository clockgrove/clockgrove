import type { SimTimeMs } from "@clockgrove/contracts";
import {
  confrontationDisagreement,
  discomfortThreshold,
  lifecycleForKind,
  validateLearnedCognition,
  type WorldEntity,
  type WorldState,
  wetThreshold,
} from "@clockgrove/domain";
import { createScheduleQueue } from "../scheduler.js";

import { enoughEvents, roundDeadline } from "../world/idle.js";
import type { WorldKernelInput } from "../world/input.js";
import { validateDecisionQueue } from "../world/schedules.js";

type Life = NonNullable<WorldState["lifecycle"]>["entries"][number];
type Well = NonNullable<WorldState["wellbeing"]>["entries"][number];

// Keep extrema on writes. Equal measurements share a slot.
class Range<T extends number | bigint> {
  readonly values: T[] = [];
  readonly counts = new Map<T, number>();
  change(value: T, delta: number) {
    const previous = this.counts.get(value) ?? 0;
    if (previous + delta === 0) this.counts.delete(value);
    else this.counts.set(value, previous + delta);
    if (previous > 0 && previous + delta > 0) return;
    let low = 0,
      high = this.values.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.values[middle]! < value) low = middle + 1;
      else high = middle;
    }
    if (delta > 0) this.values.splice(low, 0, value);
    else this.values.splice(low, 1);
  }
  get min() {
    return this.values[0]!;
  }
  get max() {
    return this.values.at(-1)!;
  }
}

const learned = new WeakSet<object>();
export const residentIndexes = new WeakMap<object, ResidentIndex>();

/** Policy-independent bounds maintained by the same observer that undoes row changes. */
export class ResidentIndex {
  readonly #actors = new Set<string>();
  readonly #sites = new Map<
    string,
    { spaceId: WorldEntity["spaceId"]; pose: Pick<WorldEntity["pose"], "frameId" | "frameVersion"> }
  >();
  readonly #kinds = new Map<string, string>();
  readonly #rooms = new Map<string, WorldEntity["spaceId"]>();
  readonly #life = new Map<string, Life>();
  readonly #births = new Map<string, Map<number, Range<bigint>>>();
  readonly #time = new Range<bigint>();
  readonly #rate = new Range<number>();
  readonly #margin = new Range<number>();
  readonly #rainRate = new Range<number>();
  readonly #rainLevel = new Range<number>();
  readonly #health = new Range<number>();
  #moving = 0;
  #gestating = 0;
  #uncomfortable = 0;
  #queue: WorldKernelInput["schedules"] | undefined;
  #decisions = new Map<string, WorldKernelInput["schedules"][number]>();

  observe(table: string, key: string, before: unknown, after: unknown) {
    if (table === "wellbeing") {
      const change = (value: unknown, delta: number) => {
        if (!value) return;
        const entry = value as Well;
        this.#health.change(entry.health, delta);
        if (entry.comfort !== "comfortable") this.#uncomfortable += delta;
      };
      change(before, -1);
      change(after, 1);
      return;
    }
    if (table !== "thing" && table !== "lifecycle") return;
    this.#birth(key, -1);
    if (table === "lifecycle") {
      if (after) this.#life.set(key, after as Life);
      else this.#life.delete(key);
    } else {
      const had = this.#actors.has(key);
      const entity = after as WorldEntity | undefined;
      this.#actor(before as WorldEntity | undefined, -1);
      if (entity?.actor) this.#kinds.set(key, entity.archetypeId);
      else this.#kinds.delete(key);
      if (entity) this.#rooms.set(key, entity.spaceId);
      else this.#rooms.delete(key);
      if (entity && !entity.actor)
        this.#sites.set(key, {
          spaceId: entity.spaceId,
          pose: { frameId: entity.pose.frameId, frameVersion: entity.pose.frameVersion },
        });
      else this.#sites.delete(key);
      this.#actor(entity, 1);
      if (had !== this.#actors.has(key)) this.#queue = undefined;
    }
    this.#birth(key, 1);
  }

  #actor(entity: WorldEntity | undefined, delta: number) {
    if (!entity?.actor || entity.lifecycle?.status === "dead") return;
    if (delta > 0) this.#actors.add(entity.objectId);
    else this.#actors.delete(entity.objectId);
    this.#time.change(entity.actor.integratedAt, delta);
    for (const m of entity.actor.meters) {
      const threshold = Math.min(m.urgent ?? Infinity, m.harm ?? Infinity);
      if (Number.isFinite(threshold)) {
        this.#margin.change(threshold - m.value, delta);
        this.#rate.change(m.perInterval, delta);
      }
      if (m.rain) {
        this.#rainRate.change(m.perInterval, delta);
        this.#rainLevel.change(m.value, delta);
      }
    }
    if (entity.movement?.status === "active") this.#moving += delta;
  }

  #birth(key: string, delta: number) {
    const life = this.#life.get(key);
    const archetype = this.#kinds.get(key);
    if (!life || !archetype || life.death) return;
    if (life.gestation) this.#gestating += delta;
    const stages = this.#births.get(archetype) ?? new Map<number, Range<bigint>>();
    const dates = stages.get(life.stageIndex) ?? new Range<bigint>();
    dates.change(life.bornAt, delta);
    if (dates.values.length) stages.set(life.stageIndex, dates);
    else stages.delete(life.stageIndex);
    if (stages.size) this.#births.set(archetype, stages);
    else this.#births.delete(archetype);
  }

  // The oldest member of each stage reaches its end first. For needs, bound
  // the most exposed resident from the earliest integration, rounding up.
  #quiet(input: WorldKernelInput, target: SimTimeMs) {
    const { state } = input.partition;
    const policy = input.pack.pack.policy;
    const { environment, wellbeing, lifecycle } = policy;
    if (
      this.#moving ||
      this.#gestating ||
      state.scriptedCognition ||
      state.ecology ||
      state.surfaces ||
      state.elements ||
      state.processes?.length ||
      state.orders?.length ||
      state.deliveries?.length ||
      state.promises?.length ||
      state.trades?.length ||
      state.claims?.length ||
      state.commons?.proposals.length ||
      state.lifts?.length ||
      state.pursuits?.some((p) => p.nextAt !== null && p.nextAt <= target)
    )
      return false;
    if (lifecycle) {
      for (const kind of lifecycle.kinds) {
        const interval = kind.reproduction.conceptionIntervalMs;
        if ((state.simulationTime / interval + 1n) * interval <= target) return false;
      }
      for (const [id, stages] of this.#births) {
        const kind = lifecycleForKind(lifecycle, id);
        if (!kind) continue;
        for (const [stage, dates] of stages) {
          const next = kind.stages[stage + 1];
          if (
            dates.min + kind.lifespanMs <= target ||
            (next && dates.min + next.startsAtAgeMs <= target)
          )
            return false;
          if (
            !kind.stages[stage] ||
            dates.max + kind.stages[stage].startsAtAgeMs > state.simulationTime
          )
            return false;
        }
      }
    }
    if (!this.#actors.size) return true;
    const rain = state.weather.rainIntensity;
    if (
      state.environment &&
      state.environment.nextWeatherBoundary <= target &&
      environment?.weatherSegments?.some((s) => (s.rainIntensity ?? 0) !== rain)
    )
      return false;
    if (wellbeing && (this.#uncomfortable || this.#health.min <= wellbeing.criticalHealth))
      return false;
    // Pair the fastest growth with the closest threshold and the oldest integration.
    // Rounding up covers any carried fraction. Protection and drying can only reduce it.
    const interval = policy.decisionIntervalMs;
    const elapsed = target - this.#time.min;
    const increase = (rate: number, scale = 1n, multiplier = 1n) =>
      Number((elapsed * BigInt(rate) * multiplier + interval * scale - 1n) / (interval * scale));
    if (this.#margin.values.length && increase(this.#rate.max) >= this.#margin.min) return false;
    if (
      environment &&
      this.#rainLevel.values.length &&
      this.#rainLevel.max + increase(this.#rainRate.max, 10000n, BigInt(rain)) >=
        Math.min(wetThreshold(environment), discomfortThreshold(environment))
    )
      return false;
    return true;
  }

  project(input: WorldKernelInput) {
    // The scope runs before decoding. Leave malformed inputs to the normal refusal path.
    try {
      if (
        !Array.isArray(input.schedules) ||
        input.input.kind !== "command" ||
        input.input.command.type !== "world.advance" ||
        input.continuation !== undefined ||
        input.byCharacter
      )
        return;
      const payload = input.input.command.payload;
      if (
        payload.lazy !== true ||
        payload.schemaVersion !== 1 ||
        typeof payload.targetTime !== "bigint" ||
        payload.targetTime < input.partition.state.simulationTime ||
        !Number.isSafeInteger(payload.maxEvents)
      )
        return;
      const reserve = (input.pack.pack.policy.wellbeing ? 2 : 1) * this.#actors.size + 1;
      if (
        !enoughEvents(
          input.pack.pack,
          input.partition.state,
          payload.targetTime,
          payload.maxEvents,
          reserve,
        )
      )
        return;
      return this.#project(input, payload.targetTime);
    } catch {
      return;
    }
  }

  #project(input: WorldKernelInput, target: SimTimeMs) {
    if (!this.#quiet(input, target)) return;
    const state = input.partition.state;
    const policy = input.pack.pack.policy;
    const queue = createScheduleQueue(input.schedules);
    if (queue[0] && queue[0].dueAt <= target) return;
    if (this.#queue !== queue) {
      if (queue.some((item) => item.kind !== "world.decision")) return;
      validateDecisionQueue(state, queue, this.#actors);
      this.#decisions = new Map(queue.map((item) => [item.payload.objectId, item]));
      this.#queue = queue.every((item) => Object.isFrozen(item.payload)) ? queue : undefined;
    }
    const cognition = input.learnedCognition;
    if (cognition !== undefined && !learned.has(cognition)) {
      validateLearnedCognition(cognition);
      if (
        Object.isFrozen(cognition) &&
        Object.keys(cognition).every((key) =>
          ["source", "schemaVersion", "entries"].includes(key),
        ) &&
        Object.isFrozen(cognition.entries) &&
        cognition.entries.every((entry) => Object.isFrozen(entry))
      )
        learned.add(cognition);
    }
    if (
      confrontationDisagreement(policy, state, {
        hasNeeds: (id) => this.#kinds.has(id),
        site: (id) => this.#sites.get(id),
      })
    )
      return;
    const named = new Set<string>();
    const cursors = new Map(state.residentRounds?.map((c) => [String(c.actorId), c] as const));
    for (const round of input.search?.map.residentRounds ?? []) {
      const cursor = cursors.get(round.actorId);
      cursors.delete(round.actorId);
      const at = cursor ? roundDeadline(cursor) : BigInt(round.intervalMs);
      if (at === null || at > target) continue;
      // Custody and inspection use named things. Travel, including a walk back to the round, and
      // damage can change other residents' physical thresholds during the same leg.
      if (this.#rooms.get(round.actorId) !== round.startSpaceId) return;
      if (round.steps.some((step) => step.kind !== "drop" && step.kind !== "inspect")) return;
      named.add(round.actorId);
      for (const step of round.steps) if (step.kind === "drop") named.add(step.objectId);
    }
    for (const cursor of cursors.values()) {
      const at = roundDeadline(cursor);
      if (at !== null && at <= target) named.add(cursor.actorId);
    }
    if (
      named.size &&
      (input.attending?.size ||
        state.waySupport?.length ||
        state.holdsFor?.length ||
        input.search?.map.playerNeeds?.harmSteps)
    )
      return;
    const schedules = [...named].flatMap((id) => this.#decisions.get(id) ?? []);
    return { queue, named: [...named], schedules };
  }
}
