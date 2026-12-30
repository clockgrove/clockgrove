import type { AudienceInclusionReason, ElementCue, WaterReading } from "@clockgrove/contracts";
import { type ElementChange, findEntity, type WorldState } from "@clockgrove/domain";
import type { WorldPerceptionPolicy } from "../cognition/perceptions.js";
import { sensesOf, visitorsOf } from "../visitor/bodies.js";
import { burningSpaces, enclosures, type Lids } from "../visitor/light.js";
import type { VisitorMap } from "../visitor/map.js";
import type { FactSense } from "../visitor/plain-facts.js";
import { openRooms } from "../visitor/routes.js";
import { openings } from "../visitor/spans.js";
import { currentSenses } from "./passages.js";
import { type DetailLevel, resolveElementAudience } from "./resolver.js";

type Sense = "sight" | "smell" | "sound";
interface FireCue {
  readonly cue: (typeof fire)[number][1];
  readonly exit?: string;
}
interface WaterCue {
  readonly cue: (typeof water)[number][1];
  readonly exit?: string;
}
interface Impression {
  readonly spaceId: string;
  readonly modality: Sense;
  readonly detailLevel: DetailLevel;
  readonly reasonCode: AudienceInclusionReason;
  readonly cues: ElementCue[];
  readonly fireCues: FireCue[];
  readonly waterCues: WaterCue[];
  readonly reducedFire: { modality: Sense; exit?: string }[];
  readonly waterLevels: WaterReading[];
}

interface Listener {
  readonly observerId: string;
  readonly personaId?: string;
  readonly spaceId: string;
  readonly senses: readonly FactSense[];
  readonly dark: boolean;
  /** Scene replay compares fire between adjacent states, even on non-water events. */
  readonly fireOnly?: boolean;
  readonly previous?: Impression | undefined;
  readonly map?: (Pick<VisitorMap, "spaces"> & Lids) | undefined;
}

const fire = [
  ["sight", "firelight"],
  ["smell", "smoke"],
  ["sound", "crackling"],
] as const;
const water = [
  ["sight", "floodwater"],
  ["sound", "splashing"],
] as const;

/** Each source has its own range and occlusions. Only combine cues after resolving them.
 * A single journal event can give one observer only one perception, even in a room full of fires. */
// package-export
export function elementImpressions(
  state: WorldState,
  policy: WorldPerceptionPolicy | undefined,
  source: readonly ElementChange[] | string,
  listener?: Listener,
) {
  const result = new Map<string, Impression>();
  const { elements } = state;
  if (!elements) return result;
  function add(
    observerId: string,
    spaceId: string,
    reasonCode: AudienceInclusionReason,
    detailLevel: DetailLevel,
    modality: Sense,
    cues: readonly ElementCue[],
    reading?: WaterReading,
    named?: FireCue | WaterCue,
    carriedByListener = false,
  ) {
    const wet = named?.cue === "floodwater" || named?.cue === "splashing";
    const flame = wet ? undefined : (named as FireCue | undefined);
    // Matching exit names (including no exit) belong to one room. Only a
    // flame the listener brings along keeps its local cues across a walk.
    if (
      flame &&
      listener?.previous &&
      (listener.previous.spaceId === listener.spaceId || carriedByListener)
    ) {
      const known = listener.previous;
      if (known.fireCues.some((old) => old.exit === flame.exit && old.cue === flame.cue)) return;
      if (
        detailLevel === "reduced" &&
        known.reducedFire.some((old) => old.exit === flame.exit && old.modality === modality)
      )
        return;
    }
    const previous = result.get(observerId);
    if (!previous || (previous.detailLevel === "reduced" && detailLevel === "full")) {
      result.set(observerId, {
        spaceId,
        reasonCode,
        detailLevel,
        modality,
        fireCues: [],
        waterCues: [],
        reducedFire: previous?.reducedFire ?? [],
        waterLevels: detailLevel === "full" && reading ? [reading] : [],
        cues: detailLevel === "full" ? [...cues] : [],
      });
    } else if (detailLevel === "full") {
      // Sight and sound for one source share a reading.
      if (reading && previous.waterLevels.at(-1) !== reading) previous.waterLevels.push(reading);
      for (const cue of cues) if (!previous.cues.includes(cue)) previous.cues.push(cue);
    }
    const impression = result.get(observerId)!;
    if (
      wet &&
      detailLevel === "full" &&
      !impression.waterCues.some((old) => old.cue === named.cue && old.exit === named.exit)
    )
      impression.waterCues.push(named as WaterCue);
    if (!flame) return;
    if (detailLevel === "full") {
      if (!impression.fireCues.some((old) => old.cue === flame.cue && old.exit === flame.exit))
        impression.fireCues.push(flame);
    } else if (
      !impression.reducedFire.some((old) => old.modality === modality && old.exit === flame.exit)
    ) {
      impression.reducedFire.push({ modality, ...(flame.exit && { exit: flame.exit }) });
    }
  }
  // Packs without a resolver use the same one open way as the turn game's fire cues.
  const rooms = listener?.map ? openRooms(openings(listener.map, state)) : undefined;
  const senses = policy && currentSenses(policy, state);
  const around = enclosures(state, listener?.map ?? policy?.liftMap);
  const lit =
    !listener && senses?.darkRooms && (elements.water.length || elements.waters?.length)
      ? new Set<string>(
          burningSpaces(state, sensesOf(visitorsOf(state), undefined), policy?.liftMap),
        )
      : undefined;
  function sense(
    spaceId: string,
    subject: string | undefined,
    signals: typeof fire | typeof water,
    reading?: WaterReading,
    carriedByListener = false,
    open = true,
  ) {
    // A flame consumed by this event still lit the water at exposure.
    if (signals === fire && open) lit?.add(spaceId);
    const dark =
      lit &&
      senses?.darkRooms &&
      Object.hasOwn(senses.darkRooms, spaceId) &&
      !senses.darkRooms[spaceId]!.some((id) => lit.has(id));
    const exits = senses?.soundExits;
    const soundNeighbors = new Set(exits && Object.hasOwn(exits, spaceId) ? exits[spaceId] : []);
    const remote = listener && listener.spaceId !== spaceId;
    const exit =
      remote && rooms?.has(spaceId)
        ? rooms.get(listener.spaceId)?.exits.find((way) => way.to === spaceId)?.name
        : undefined;
    for (const [modality, cue] of signals) {
      if (modality === "sight" && !open) continue;
      if (reading?.level === 0 && modality === "sound") continue;
      const dry = reading?.level === 0;
      const cues = dry ? [] : [cue];
      const named = listener && !dry ? { cue, ...(exit && { exit }) } : undefined;
      if (!listener && signals === water && modality === "sight" && dark) continue;
      if (listener) {
        if (remote) {
          if (modality !== "sound" && (signals === water || !exit)) continue;
          if (policy ? !soundNeighbors.has(listener.spaceId) : !exit) continue;
        }
        if (
          !listener.senses.includes(modality === "sound" ? "hearing" : modality) ||
          (modality === "sight" && listener.dark && signals === water)
        )
          continue;
        if (!policy) {
          add(
            listener.observerId,
            listener.spaceId,
            remote ? "nearby-peer" : "space-contents",
            "full",
            modality,
            cues,
            remote ? undefined : reading,
            named,
            carriedByListener,
          );
          continue;
        }
      }
      if (!policy) continue;
      for (const reason of resolveElementAudience(
        state,
        policy.policy,
        spaceId,
        subject,
        modality,
        { soundNeighbors, ...(listener && { listener }), openWay: !!exit },
      )) {
        if (listener && reason.observerId !== listener.observerId) continue;
        // Only a sound can be sensed without telling what it is or where it comes from.
        if (remote && reason.detailLevel === "reduced" && modality !== "sound") continue;
        const code = reason.sources[0];
        if (code && reason.detailLevel !== "none")
          add(
            reason.observerId,
            reason.heardIn ?? spaceId,
            code,
            reason.detailLevel,
            modality,
            cues,
            remote ? undefined : reading,
            named,
            carriedByListener,
          );
      }
    }
  }
  if (typeof source === "string") {
    const heated = findEntity(state.entities, source);
    const place = heated && elements.things[source]?.heat === "burning" && around(heated);
    if (place) sense(place.root.spaceId, place.root.objectId, fire, undefined, false, place.open);
    return result;
  }
  const consumed = new Set(
    source.flatMap((change) => (change.kind === "burned" ? [change.objectId] : [])),
  );
  if (elements.fire) {
    for (const [id, thing] of Object.entries(elements.things))
      if (thing.heat === "burning") consumed.add(id);
    for (const id of [...consumed].sort()) {
      const entity = findEntity(state.entities, id);
      const place = entity && around(entity);
      if (!place) continue;
      const { root, open } = place;
      // A move journals the body and its load separately. Between those rows a
      // carried flame still travels with its holder. Shared personas can have
      // bodies in different rooms, in which case only the item's place is certain.
      const holder = root.heldBy;
      const carriers =
        listener && holder?.kind === "persona"
          ? state.visitors?.filter((body) => body.personaId === holder.personaId && body.spaceId)
          : undefined;
      const carriedAt = carriers?.length === 1 && carriers[0]!.spaceId;
      const carriedByListener =
        !!carriedAt && holder?.kind === "persona" && holder.personaId === listener?.personaId;
      sense(carriedAt || root.spaceId, root.objectId, fire, undefined, carriedByListener, open);
    }
  }
  if (listener?.fireOnly) return result;
  const moving = new Set<string>();
  for (const { spaceId, level, levels } of elements.waters ?? []) {
    moving.add(spaceId);
    sense(spaceId, undefined, water, { level, description: levels[level]! });
  }
  for (const [spaceId, depth] of elements.water)
    if (!moving.has(spaceId) && (depth === "deep" || depth === "shallow"))
      sense(spaceId, undefined, water);
  return result;
}
