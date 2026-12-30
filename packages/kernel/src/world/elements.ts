// package-export: *

import type { WorldPersonaId } from "@clockgrove/contracts";
import {
  type Elements,
  type Holder,
  hasCharacter,
  hasMaterial,
  holderKey,
  observerCandidates,
  pourRules,
  type WorldBehaviorPolicy,
  type WorldElements,
  type WorldState,
  waterSensitiveLight,
  withheldFrom,
  withWaterBodies,
} from "@clockgrove/domain";
import {
  type ElementAct,
  type ElementRules,
  type ElementWorld,
  elementRules,
  stepElements,
  type Where,
} from "../elements.js";
import { sharedWorld, withheldFromCharacter } from "./ownership.js";
import { active, containmentPath, entitiesById } from "./things.js";
import { floatingLevels } from "./waters.js";

/** Reach and consent are checked by the acting family. An act consumes no exposure interval. */
export function actOnElements(
  rules: ElementRules,
  before: Elements,
  world: ElementWorld,
  act: ElementAct,
) {
  return stepElements(rules, before, world, act, "immediate");
}

/**
 * One barrier of world time. The scheduler must stop at each deadline, so a later weather
 * segment is never applied retroactively. Empty time before the deadline does no work.
 */
export function advanceElements(
  rules: ElementRules,
  before: Elements,
  world: ElementWorld,
  state: WorldState,
  policy: WorldBehaviorPolicy,
  integratedAt: bigint,
) {
  const dueAt = integratedAt + policy.decisionIntervalMs;
  if (state.simulationTime !== dueAt) return;
  const rain = state.weather.rainIntensity > 0;
  const record = state.environment;
  const chill = record && policy.environment?.weatherSegments?.[record.segmentIndex]?.chills;
  const phase = policy.environment?.phases?.find(({ name }) => name === record?.phase);
  return stepElements(rules, before, world, undefined, {
    rain,
    sun: !rain && !chill && phase?.drying === true,
    ...(chill && { chill }),
  });
}

type WorldElementSource = Omit<Parameters<typeof elementRules>[0], "entities"> & {
  readonly entities: readonly {
    readonly id: string;
    readonly material?: string;
    readonly protected?: boolean;
    readonly waterSensitiveLight?: boolean;
  }[];
};

/** Compile pack data once, retaining local skies across exposure intervals. */
export function initialWorldElements(
  source: WorldElementSource,
  integratedAt: bigint,
  intervalMs: bigint,
  waters?: WorldElements["waters"],
  ties?: WorldElements["ties"],
): WorldElements | undefined {
  const base = compileElements(source, integratedAt, intervalMs, !!waters);
  if (!base || (!waters && !base.fire)) return base;
  const masses = (source.facts ?? []).flatMap((f) =>
    f.fact === "mass" && typeof f.value === "number" ? [[f.subject, f.value] as const] : [],
  );
  const compiled = {
    ...base,
    ...((waters || masses.length) && { masses }),
    ...(ties?.length && { ties }),
  };
  return waters ? withWaterBodies(compiled, waters) : compiled;
}

function compileElements(
  source: WorldElementSource,
  integratedAt: bigint,
  intervalMs: bigint,
  dynamic: boolean,
): WorldElements | undefined {
  const protectedThings = new Set(
    source.entities.filter((item) => item.protected).map((item) => item.id),
  );
  const covered: string[] = [];
  const fixedSkies: [string, "rain" | "sun"][] = [];
  for (const { subject, fact, value } of source.facts ?? []) {
    if (fact !== "sky") continue;
    if (value === "covered") covered.push(subject);
    if (value === "rain" || value === "sun") fixedSkies.push([subject, value]);
  }
  const local = {
    ...(source.amounts?.pours && { pours: source.amounts.pours }),
    covered,
    ...(fixedSkies.length && { fixedSkies }),
  };
  // Physics alone does not schedule exposure in a world without elements.
  const exposed = !!(
    source.amounts?.materials?.length ||
    dynamic ||
    source.fire ||
    source.entities.some((item) => item.waterSensitiveLight) ||
    source.facts?.some(({ fact, value }) =>
      fact === "material"
        ? typeof value === "string" && hasMaterial(value, source.amounts)
        : ["sky", "water", "wetness", "heat", "capacity"].includes(fact),
    )
  );
  if (!exposed) return;
  const rules = elementRules(source, undefined, protectedThings);
  if (!rules) {
    // A flooded room can be heard even when the pack tracks no individual things.
    const water = new Map(
      (source.facts ?? []).flatMap(({ subject, fact, value }) =>
        fact === "water" && (value === "shallow" || value === "deep")
          ? [[subject, value] as const]
          : [],
      ),
    );
    if (!dynamic && !water.size) return;
    return {
      integratedAt,
      intervalMs,
      fire: source.fire === true,
      water: [...water],
      ...local,
      fuels: [],
      things: {},
      spilled: [],
    };
  }
  return {
    ...rules.start,
    integratedAt,
    intervalMs,
    fire: rules.fire,
    ...local,
    water: [...rules.water],
    fuels: rules.tracked.map((id) => ({
      id,
      ...(rules.materials.has(id) && { material: rules.materials.get(id)! }),
      ...(rules.capacity.has(id) && { capacity: rules.capacity.get(id)! }),
      sealed: (["wetness", "heat", "contents"] as const).filter(
        (key) => rules.sealed[key].has(id) || (key !== "contents" && protectedThings.has(id)),
      ),
      declared: rules.declared.has(id),
      unburnable: rules.unburnable.has(id),
    })),
  };
}

export function worldElementRules(value: WorldElements): ElementRules {
  const { fuels } = value;
  const sealed = (key: keyof ElementRules["sealed"]) =>
    new Set(fuels.filter((f) => f.sealed.includes(key)).map((f) => f.id));
  return {
    fire: value.fire,
    pours: pourRules(value),
    tracked: fuels.map((f) => f.id),
    materials: new Map(fuels.flatMap((f) => (f.material ? [[f.id, f.material] as const] : []))),
    capacity: new Map(fuels.flatMap((f) => (f.capacity ? [[f.id, f.capacity] as const] : []))),
    declared: new Set(fuels.filter((f) => f.declared).map((f) => f.id)),
    sealed: { heat: sealed("heat"), wetness: sealed("wetness"), contents: sealed("contents") },
    unburnable: new Set(fuels.filter((f) => f.unburnable).map((f) => f.id)),
    sky: new Map([
      ...value.covered.map((id) => [id, "covered"] as const),
      ...(value.fixedSkies ?? []),
    ]),
    water: new Map(value.water),
    ...(value.waters && { movingWater: new Set(value.waters.map((b) => b.spaceId)) }),
    start: { things: value.things, spilled: value.spilled },
  };
}

export function elementScene(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  actor?: Holder,
  upholds?: ElementWorld["upholds"],
): ElementWorld {
  const shared = sharedWorld(state);
  const spared = (id: string, by?: string) => {
    if (by?.startsWith("character:"))
      return withheldFromCharacter(state, policy, id, by.slice("character:".length)) !== undefined;
    if (!shared) return false;
    const who: Holder | null = by?.startsWith("persona:")
      ? { kind: "persona", personaId: by.slice("persona:".length) as WorldPersonaId }
      : null;
    return withheldFrom(state, policy.ownership, id, who) !== undefined;
  };
  const scene = materialScene(
    state,
    actor ? holderKey(actor) : "",
    spared,
    floatingLevels(state, policy),
  );
  return upholds ? { ...scene, upholds } : scene;
}

/** Replay already has the resolved act and its authorization. */
export function materialScene(
  state: WorldState,
  actor: string,
  spared: (id: string, by?: string) => boolean,
  floating?: ReadonlyMap<string, number>,
): ElementWorld {
  const entities = entitiesById(state.entities);
  const masses = new Map(state.elements?.masses);
  const where = new Map<string, Where>();
  const placements = new Map<string, string>();
  const broken = new Set<string>();
  const fuels = new Map(state.elements?.fuels.map(({ id, placedBy }) => [id, placedBy]));
  for (const id of [...observerCandidates(state.entities, { burning: true })].sort())
    if (!fuels.has(id)) fuels.set(id, undefined);
  for (const [id, placedBy] of fuels) {
    const entity = entities.get(id);
    if (!entity || !active(entity) || hasCharacter(entity)) continue;
    if (entity.useCondition?.broken || entity.useCondition?.consumed) broken.add(id);
    if (placedBy) placements.set(id, placedBy);
    else if (entity.carriage?.last)
      placements.set(id, holderKey({ kind: "persona", personaId: entity.carriage.last }));
    const container = entity.containment?.containerId;
    const outer = entities.get(containmentPath(entities, id).at(-1)!) ?? entity;
    where.set(id, {
      ...(waterSensitiveLight(entity) && { waterSensitiveLight: true }),
      spaceId: outer.spaceId,
      ...(floating?.has(outer.objectId) && { floatingAt: floating.get(outer.objectId)! }),
      ...(container && { container }),
      ...(outer.heldBy && { holder: holderKey(outer.heldBy) }),
    });
  }
  return {
    where,
    was: where,
    actor,
    broken,
    pieces: new Map(),
    mass: (id) =>
      entities.get(id)?.damage?.mass ?? masses.get(id) ?? entities.get(id)?.physics?.mass,
    placedBy: (id) => where.get(id)?.holder ?? placements.get(id),
    spared,
    fireWithheld: spared,
    upholds: () => false,
  };
}
