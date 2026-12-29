import { type EventId, encodeCanonicalNode } from "@clockgrove/contracts";
import {
  type ElementChange,
  type Elements,
  findEntity,
  isBorne,
  type WorldBehaviorPolicy,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import type { ElementWorld } from "../elements.js";
import { withAmounts } from "../visitor/amounts.js";
import { visitorsOf } from "../visitor/bodies.js";
import { settleExposure } from "../visitor/damage.js";
import { visitorDark } from "../visitor/light.js";
import type { InstalledMap, MobilityState } from "../visitor/possessions.js";

type RecordOfLoss = Extract<WorldEvent, { type: "structure.damaged" }>["payload"];

function loss(
  map: InstalledMap,
  current: MobilityState,
  id: string,
  kind: "fire" | "water",
  absent: ReadonlySet<string>,
  criticalHealth?: number,
) {
  const root = findEntity(current.state.entities, id);
  if (!root || !current.state.structure?.some((p) => p.id === id)) return;
  const cause = (kind + "-" + current.state.revision + "-" + id) as EventId;
  return { cause, result: settleExposure(map, current, root, cause, kind, absent, criticalHealth) };
}

/** Charge a new flame only for the extra things it would bring down. */
export function endangered(
  map: InstalledMap,
  current: MobilityState,
  id: string,
  alight: readonly string[],
  criticalHealth?: number,
) {
  const parts = current.state.structure;
  if (!parts?.some((p) => p.id === id)) return;
  const others = new Set(alight.filter((key) => parts.some((p) => p.id === key)));
  const first = others.values().next().value;
  const prior = first && loss(map, current, first, "fire", others)?.result;
  return loss(map, prior && prior.ok ? prior : current, id, "fire", others.add(id), criticalHealth)
    ?.result;
}

/** Reserve one cascade at a time. Never expose a partially accepted collapse to the clock. */
export function structuralExposure(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  scene: ElementWorld,
  installed?: InstalledMap,
) {
  const notices: ((elements: Elements) => RecordOfLoss)[] = [];
  if (
    !state.structure?.length ||
    !state.elements ||
    (!state.elements.waters &&
      !state.elements.water.some(([, depth]) => depth === "deep") &&
      !state.elements.fuels.some(({ id }) => state.elements!.things[id]?.heat === "burning"))
  )
    return { scene };
  let refusal: string | undefined;
  const fires = new Map<string, { cause: EventId; setter?: string }>();

  const base = installed ?? { entrySpaceId: "", spaces: [], entities: [], spaceDefinitions: [] };
  const map = { ...base, ...withAmounts(base, policy.amounts, state) };
  let current: MobilityState = { state, possessions: visitorsOf(state).held() };
  const soaked = new Set<string>();
  const absent = new Set<string>();
  // Moving water can lift a post even below the deep mark. Keep its old landing
  // place when the current has already moved it out of the structure.
  if (state.elements.waters) {
    const wet = new Set(
      state.elements.waters.filter((body) => body.level > 0).map((body) => body.spaceId),
    );
    for (const { id, standingAt } of state.structure) {
      const thing = findEntity(state.entities, id);
      if (!thing || thing.damage?.fallen) continue;
      if (
        scene.where.get(id)?.floatingAt !== undefined ||
        (standingAt &&
          wet.has(standingAt.spaceId) &&
          (standingAt.spaceId !== thing.spaceId ||
            standingAt.pose.coordinates.some((value, i) => value !== thing.pose.coordinates[i])))
      )
        absent.add(id);
    }
  }
  const drifting = absent.values().next().value;
  function accept(id: string, kind: "fire" | "water", setter?: string, carrier?: string) {
    const missing = kind === "fire" ? new Set(absent).add(id) : absent;
    const plan = loss(map, current, id, kind, missing, policy.wellbeing?.criticalHealth);
    if (!plan) return true;
    const { cause, result } = plan;
    if (!result.ok) {
      if (result.code === "no-harm" && map.playerNeeds?.harmSteps?.collapse)
        refusal = result.reason;
      return false;
    }
    const by = setter ?? carrier;
    if (
      kind === "fire" &&
      [...result.affected].some(
        (key) => scene.fireWithheld?.(key, by) || (carrier && scene.spared(key, carrier)),
      )
    )
      return false;
    if (kind === "fire") {
      absent.add(id);
      fires.set(id, { cause, ...(by && { setter: by }) });
    }
    const before = current.state;
    current = result;
    const { changes, ...fields } = result.effects;
    if (!fields.revised.length && !changes.length) return true;
    const damage = { ...fields, changes: changes.map(({ personaId: _, ...change }) => change) };
    const source = { cause, root: id, loss: kind, ...(by && { setter: by }) };
    if (!changes.length) notices.push(() => ({ ...source, damage }));
    damage.changes.forEach((change, index) => {
      const prior = findEntity(before.entities, change.objectId)!;
      // A landing is lit by the fires left after this exposure, including new fires.
      notices.push((elements) => {
        const notice =
          change.to === "fallen" || change.to === "broken"
            ? {
                prior: encodeCanonicalNode({
                  objectId: prior.objectId,
                  archetypeId: prior.archetypeId,
                  pose: prior.pose,
                  spaceId: prior.spaceId,
                  ...(prior.containment && { containment: prior.containment }),
                }),
                origin: prior.spaceId,
                originLit: !visitorDark(map, prior.spaceId, before),
                lit: !visitorDark(map, change.spaceId, {
                  ...result.state,
                  elements: { ...state.elements!, ...elements },
                }),
              }
            : undefined;
        return { ...source, change, ...(!index && { damage }), ...(notice && { notice }) };
      });
    });
    return true;
  }
  return {
    scene: {
      ...scene,
      soaked: (id: string) => soaked.add(id),
      upholds: (id: string, by: string, alight: readonly string[]) => {
        const plan = endangered(map, current, id, alight);
        return !!plan?.ok && [...plan.affected].some((key) => scene.spared(key, by));
      },
      burnThrough: (id: string, setter: string | undefined, carrier: string | undefined) =>
        accept(id, "fire", setter, carrier),
    },
    refusal: () => refusal,
    changes(changes: readonly ElementChange[]) {
      return fires.size
        ? changes.map((change) =>
            change.kind === "burned" ? { ...change, ...fires.get(change.objectId) } : change,
          )
        : changes;
    },
    uncovered() {
      return state.entities.filter(
        (entity) =>
          entity.locationId && !findEntity(current.state.entities, entity.objectId)?.locationId,
      );
    },
    finish(elements: Elements) {
      if (drifting) accept(drifting, "water");
      if (soaked.size)
        for (const part of state.structure ?? []) {
          const at = scene.where.get(part.id);
          const thing = findEntity(current.state.entities, part.id);
          if (
            !at ||
            !thing ||
            thing.damage?.fallen ||
            (part.build && !part.standingAt) ||
            at.container ||
            at.holder ||
            isBorne(state, part.id) ||
            absent.has(part.id) ||
            at.floatingAt !== undefined
          )
            continue;
          if (soaked.has(part.id) && !elements.things[part.id]?.ash)
            accept(part.id, "water", scene.placedBy(part.id));
        }
      return notices.map((notice) => notice(elements));
    },
  };
}
