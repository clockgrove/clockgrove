import {
  amountInWords,
  amountKind,
  countInWords,
  findEntity,
  isCharacter,
  lifecycleForKind,
  ownerOf,
  pourRules,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
  wetThreshold,
} from "@clockgrove/domain";
import { CONDITION_STEPS } from "../breakage.js";
import { worldContinuousAt } from "../world/continuous.js";
import { visitorCondition } from "./condition.js";
import { useConditions } from "./effects.js";
import { conditionWords, thingFasteningHold, withFastenings } from "./fastenings.js";
import type { VisitorObserver } from "./knowledge.js";
import type { LivingScene } from "./living-look.js";
import { type CarryingMap, VISITOR_BODY_KIND, visitorFactRecord } from "./loads.js";
import { factInWords } from "./plain-facts.js";
import { archetype, ceilingOf, containerOpen } from "./possessions.js";
import { sensedElements } from "./sensed-facts.js";
import { ALTERED } from "./thing-readings.js";
import { type Item, visitorHandle, visitorItemById } from "./things.js";

type Policy = CarryingMap &
  Pick<WorldBehaviorPolicy, "ecology" | "lifecycle" | "plots" | "utility"> & {
    growthPolicy?: WorldBehaviorPolicy;
  };
type Reading = {
  subject: string;
  fact: string;
  value: string;
  words: string;
  senses: readonly ["sight"];
};
type View = { scene: LivingScene; observer: VisitorObserver; subject: string };
type Vocabulary = Record<string, readonly string[]>;

/** Names and public descriptions available to each resident, independent of today's selection. */
export function residentActivities(policy: Policy, id: string) {
  const utility = policy.utility;
  const tasks = utility?.work?.residents.find((r) => r.actorId === id)?.tasks;
  return [
    ...(utility?.repertoire?.routines ?? []),
    ...(utility?.familySafety ?? []).filter(
      (group) => !group.members || group.members.some((member) => member === id),
    ),
    ...(utility?.work?.kinds.filter((job) => tasks?.includes(job.kind)) ?? []),
  ].map(({ kind, words }) => ({ kind, words }));
}

// The glance bands of countInWords repeat above a hundred.
const counts = [...new Set(Array.from({ length: 101 }, (_, n) => countInWords(n)))];
const levels = ["empty", "partly full", "full"];
const level = (quantity: number, capacity: number) =>
  quantity === 0 ? "empty" : quantity >= capacity ? "full" : "partly full";

function states(
  policy: Policy,
  state: WorldState,
  item: Item,
  thing: WorldEntity,
  target: View | { contents: readonly string[] },
) {
  const view = "scene" in target ? target : undefined;
  const id = thing.objectId;
  const facts: Reading[] = [];
  const vocabulary: Vocabulary = {};
  const record = (fact: string) => visitorFactRecord(policy, id, fact);
  const secret = (fact: string) =>
    record(fact)?.secret || (thing.partOf && visitorFactRecord(policy, thing.partOf, fact)?.secret);
  function tell(fact: string, values: readonly string[], value?: string, words?: string) {
    if (secret(fact)) return;
    if (!view) vocabulary[fact] = values;
    else if (value !== undefined && words)
      facts.push({ subject: view.subject, fact, value, words, senses: ["sight"] });
  }
  const owned = ownerOf(state, policy.ownership, id);
  const owner = owned?.owner;
  const mine = owner?.kind === "persona" && owner.personaId === view?.observer.personaId;
  const other = !!view && ((!!owner && !mine) || !!view.scene.inView.get(id)?.carriedOpenly);
  if (!(owner?.kind === "character" && owner.objectId === id)) {
    let whose: string | undefined;
    if (owner?.kind === "character" && view) {
      const person = view.scene.shown.get(owner.objectId);
      if (person && view.scene.residents.has(person.id)) whose = person.name;
    }
    const value =
      owner?.kind === "persona"
        ? mine
          ? "yours"
          : "another"
        : (owner?.kind ?? (owned ? "everyone" : undefined));
    const words = mine
      ? "It is yours."
      : owner?.kind === "persona"
        ? "It belongs to another player."
        : owner?.kind === "household"
          ? "It belongs to a household here."
          : owner?.kind === "side"
            ? "It belongs to a side in a game."
            : owner
              ? `It belongs to ${whose ?? "someone else"}.`
              : "It belongs to everyone.";
    tell("owner", ["yours", "another", "character", "household", "side", "everyone"], value, words);
  }
  const container = policy.mobility?.archetypes.find((a) => a.id === archetype(thing))?.container;
  const shut = container && !containerOpen(policy.mobility, thing);
  const closed = view && shut;
  const status = visitorCondition(policy, state, thing, view?.observer.senses.burning.includes(id));
  const element = state.elements?.things[id];
  const hidden =
    policy.secretElements?.has(id) ||
    ["material", "capacity", "amount", "holds", "heat", "wetness"].some(secret);
  if (!hidden) {
    if (element || policy.fire) tell("ash", ["ash"], status.ash ? "ash" : undefined, status.ash);
    if (view && status.ash) return { facts, vocabulary };
    if (item.light) {
      const lit = status.lit ? "lit" : "unlit";
      tell("lit", ["lit", "unlit"], lit, `It is ${lit}.`);
    }
    if (item.light || element || policy.fire || status.burning)
      tell("burning", ["burning"], status.burning ? "burning" : undefined, "It is burning.");
    if (element) {
      const fuel = state.elements?.fuels?.find((f) => f.id === id);
      const readings = sensedElements(element, fuel, ["sight"]);
      const wet = readings.find((r) => r.fact === "wetness");
      tell("wetness", ["soaked"], wet ? "soaked" : undefined, wet?.words);
      const heat = readings.find((r) => r.fact === "heat" && r.value !== "burning");
      tell(
        "heat",
        fuel?.material === "wax" ? ["frozen", "hot", "charred"] : ["frozen", "charred"],
        typeof heat?.value === "string" ? heat.value : undefined,
        heat?.words,
      );
      if (!other && fuel?.capacity) {
        const holds = readings.find((r) => r.fact === "holds");
        tell(
          "holds",
          "contents" in target ? target.contents : [],
          element.holds ?? "nothing",
          holds?.words,
        );
        const amount = level(element.amount ?? 0, fuel.capacity);
        tell("amount", levels, amount, `It is ${amount}.`);
      }
    }
    if (!closed && !other && item.light && thing.resource?.capacity) {
      const fuel = level(thing.resource.quantity, thing.resource.capacity);
      tell(
        "fuel",
        levels,
        fuel,
        item.light.flame ? `Its fuel supply is ${fuel}.` : `Its supply is ${fuel}.`,
      );
    }
  }
  const plant = policy.ecology?.plants.find((p) => p.objectId === id);
  const growth = plant && state.ecology?.plants.find((p) => p.objectId === id);
  if (plant && !secret("wetness") && !secret("growth")) {
    const { growthPolicy } = policy;
    let soil: string | undefined;
    if (view && growth && growthPolicy?.environment) {
      const settled =
        growth.integratedAt < state.simulationTime
          ? worldContinuousAt(state, growthPolicy, state.simulationTime, new Set([id])).plants[0]
          : undefined;
      soil =
        (settled?.wetness ?? growth.wetness) >= wetThreshold(growthPolicy.environment)
          ? "wet"
          : "dry";
    }
    tell("soil", ["dry", "wet"], soil, `The soil is ${soil}.`);
  }
  const resource = thing.resource;
  if (resource && !hidden && !closed && !secret("store") && !secret("quantity")) {
    const firstYield = plant?.stages.findIndex((stage) => stage.yield);
    const bears = firstYield !== undefined && firstYield >= 0;
    if (bears && !secret("growth")) {
      const bare = growth && growth.stage >= firstYield && resource.quantity === 0;
      tell("harvest", ["bare"], bare ? "bare" : undefined, "It is picked bare.");
    }
    if (!other && !(item.light && resource.capacity) && !(bears && secret("harvest"))) {
      const capacity = Math.min(
        resource.capacity ?? Infinity,
        policy.ecology?.waterHolders?.find((h) => h.objectId === id)?.capacity ?? Infinity,
        policy.plots?.water?.vessels.find((v) => v.objectId === id)?.capacity ?? Infinity,
      );
      const bounded = Number.isFinite(capacity);
      const value = bounded
        ? level(resource.quantity, capacity)
        : resource.quantity === 0
          ? "empty"
          : "not empty";
      const words =
        value === "not empty"
          ? "There is some left."
          : value === "partly full" && resource.quantity * 2 === capacity
            ? "It is half full."
            : `It is ${value}.`;
      tell("store", bounded ? levels : ["empty", "not empty"], value, words);
    }
  }
  const kind = amountKind(policy, thing.resource?.kind);
  if (!closed && !other && !secret("amount") && kind && thing.resource && !thing.individual) {
    const count = thing.resource.quantity;
    tell("count", counts, countInWords(count), amountInWords(kind, count));
  }
  if (isCharacter(thing)) {
    for (const trait of visibleTraits(policy, thing.archetypeId))
      tell(trait.fact, [trait.value], trait.value, trait.words);
    const action = thing.selectedAction;
    const walking = thing.movement?.status === "active";
    const seen =
      action?.words && (!action.targetObjectId || view?.scene.shown.has(action.targetObjectId));
    const activity = walking
      ? "walking"
      : seen
        ? action.kind
        : action?.kind === "rest"
          ? "resting"
          : undefined;
    const values = view
      ? []
      : ["walking", "resting", ...residentActivities(policy, id).map((a) => a.kind)];
    tell("activity", values, activity, !walking && seen ? action.words : `They are ${activity}.`);
  }
  const life = policy.lifecycle && lifecycleForKind(policy.lifecycle, thing.archetypeId);
  const stages = plant?.stages ?? life?.stages;
  if (stages) {
    const index = plant
      ? growth?.stage
      : state.lifecycle?.entries.find((e) => e.objectId === id)?.stageIndex;
    const name = index === undefined ? undefined : stages[index]?.name;
    tell(
      "growth",
      stages.map((s) => s.name),
      name,
      `It is at the ${name} stage.`,
    );
  }
  const hold = thingFasteningHold(policy.fastenings ?? [], state.fastenings ?? {}, id, state);
  if (hold)
    tell(
      "fastening",
      ["fastened", "open", "broken"],
      hold.condition,
      conditionWords(
        hold.fastening,
        hold.condition,
        "it",
        hold.fastening.to ? "another object" : undefined,
      ),
    );
  const hasLid = hold && hold.fastening.to === undefined;
  // A bar can shut even a container without a lid fastening.
  if (container && (!view || hasLid || shut)) {
    const lid = shut ? "closed" : "open";
    tell("lid", hasLid ? ["open", "closed"] : ["closed"], lid, `It is ${lid}.`);
  }
  const placed = ceilingOf(policy, thing.archetypeId) === "anchored" ? ["heldBy", "restsOn"] : [];
  for (const fact of ["size", "material", "moves", "bears", ...placed]) {
    const raw =
      fact === "material"
        ? (thing.physics?.material ?? visitorFactRecord(policy, thing.partOf ?? id, fact)?.value)
        : record(fact)?.value;
    if (typeof raw === "string" || (fact === "bears" && typeof raw === "number")) {
      const { value, words } = factInWords(fact, raw);
      if (typeof value === "string") tell(fact, [value], value, words);
    }
  }
  if (!secret("condition")) {
    const changes = useConditions(status.condition);
    const initial = record("condition")?.value;
    const damage = status.condition?.broken
      ? "broken"
      : (thing.damage?.step ?? (thing.useCondition?.mark ? "marked" : undefined));
    if (damage || policy.harm || policy.fire || item.targetUses || initial || policy.structure) {
      tell("damage", CONDITION_STEPS, damage, `It is ${damage}.`);
      const grades = ["light", "moderate", "deep"] as const;
      const mark = thing.useCondition?.mark;
      if (!view || (mark && damage === "marked"))
        tell(
          "mark",
          grades,
          mark && grades[mark - 1],
          changes.find((c) => c.value === "marked")?.words,
        );
      tell(
        "repair",
        ["mended"],
        thing.damage?.mended ? "mended" : undefined,
        "It has been mended.",
      );
    }
    if (
      typeof initial === "string" &&
      (!view || (!damage && !changes.some((c) => ALTERED.has(c.value))))
    )
      tell("condition", [initial], initial, factInWords("condition", initial).words);
    for (const key of ["opened", "consumed", "bound", "led"]) {
      const change = changes.find((c) => c.value === key);
      if (change || item.targetUses || policy.harm || policy.carrying)
        tell(key, [key], change?.value, change?.words);
    }
  }
  return { facts, vocabulary };
}

/** Read only individually revealed handles from a sighted scene. */
export function visibleThings(
  policy: Policy,
  state: WorldState,
  scene: LivingScene,
  observer: VisitorObserver,
): Reading[] {
  policy = withFastenings(policy, state);
  const result: Reading[] = [];
  for (const [id, shown] of scene.shown) {
    const item = visitorItemById(policy, id);
    const thing = scene.inView.get(id)?.entity;
    if (item && thing && visitorHandle(policy, item) === shown.id)
      result.push(
        ...states(policy, state, item, thing, { scene, observer, subject: shown.id }).facts,
      );
  }
  return result;
}

/** The pack uses authored ids even for objects whose visitor handles are opaque. */
export function thingVocabulary(policy: Policy, state: WorldState): Record<string, Vocabulary> {
  policy = withFastenings(policy, state);
  const contents = ["nothing", ...Object.keys(pourRules(state.elements))];
  return Object.fromEntries(
    policy.entities.map((item) => {
      const thing = findEntity(state.entities, item.id);
      return [item.id, thing ? states(policy, state, item, thing, { contents }).vocabulary : {}];
    }),
  );
}

/** Visible traits of the body being examined. */
export function visibleTraits(policy: CarryingMap, subject: string = VISITOR_BODY_KIND) {
  return ["hands", "reach", "strength", "height"].flatMap((fact) => {
    const record = visitorFactRecord(policy, subject, fact);
    if (record?.secret || (typeof record?.value !== "number" && typeof record?.value !== "string"))
      return [];
    const { value, words } = factInWords(fact, record.value);
    return [
      { fact, value: typeof value === "number" ? countInWords(value) : String(value), words },
    ];
  });
}

export function visitorVocabulary(policy: CarryingMap) {
  const traits: Vocabulary = Object.fromEntries(
    visibleTraits(policy).map(({ fact, value }) => [fact, [value]]),
  );
  if (policy.playerNeeds) {
    traits.condition = ["dead", "hurt", "ill", "well", "treated"];
    const clothing = policy.playerNeeds.clothing?.flatMap(
      (id) => visitorItemById(policy, id)?.name ?? [],
    );
    if (clothing?.length) traits.wears = clothing;
  }
  return traits;
}
