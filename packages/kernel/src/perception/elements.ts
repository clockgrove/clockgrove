import type { AudienceInclusionReason, ElementCue } from "@clockgrove/contracts";
import type { ElementChange, WorldState } from "@clockgrove/domain";
import type { WorldPerceptionPolicy } from "../cognition/perceptions.js";
import { exposed } from "../visitor/light.js";
import type { VisitorMap } from "../visitor/map.js";
import type { FactSense } from "../visitor/plain-facts.js";
import { openRooms } from "../visitor/routes.js";
import { type DetailLevel, resolveElementAudience } from "./resolver.js";

type Sense = "sight" | "smell" | "sound";
interface Impression {
  readonly spaceId: string;
  readonly modality: Sense;
  readonly detailLevel: DetailLevel;
  readonly reasonCode: AudienceInclusionReason;
  readonly cues: ElementCue[];
}

interface Listener {
  readonly observerId: string;
  readonly spaceId: string;
  readonly senses: readonly FactSense[];
  readonly dark: boolean;
  readonly map?: Pick<VisitorMap, "spaces"> | undefined;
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
  ) {
    const previous = result.get(observerId);
    if (!previous || (previous.detailLevel === "reduced" && detailLevel === "full")) {
      result.set(observerId, {
        spaceId,
        reasonCode,
        detailLevel,
        modality,
        cues: detailLevel === "full" ? [...cues] : [],
      });
    } else if (detailLevel === "full") {
      for (const cue of cues) if (!previous.cues.includes(cue)) previous.cues.push(cue);
    }
  }
  // Packs without a resolver use the same one open way as the turn game's fire cues.
  const rooms = !policy && listener?.map ? openRooms(listener.map) : undefined;
  const lit = new Set<string>();
  if (!listener && policy?.darkRooms && elements.water.length)
    for (const entity of state.entities)
      if (entity.burning && exposed(entity)) lit.add(entity.spaceId);
  function sense(
    spaceId: string,
    subject: string | undefined,
    signals: typeof fire | typeof water,
  ) {
    if (signals === fire) lit.add(spaceId);
    const dark =
      policy?.darkRooms &&
      Object.hasOwn(policy.darkRooms, spaceId) &&
      !policy.darkRooms[spaceId]!.some((id) => lit.has(id));
    const exits = policy?.soundExits;
    const soundNeighbors = new Set(exits && Object.hasOwn(exits, spaceId) ? exits[spaceId] : []);
    for (const [modality, ...cues] of signals) {
      if (!listener && signals === water && modality === "sight" && dark) continue;
      if (listener) {
        const remote = listener.spaceId !== spaceId;
        if (remote) {
          if (policy) {
            if (modality !== "sound" || !soundNeighbors.has(listener.spaceId)) continue;
          } else if (
            (signals === water && modality !== "sound") ||
            !rooms?.has(spaceId) ||
            !rooms.get(listener.spaceId)?.exits.some((exit) => exit.to === spaceId)
          )
            continue;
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
        { soundNeighbors, ...(listener && { listener }) },
      )) {
        if (listener && reason.observerId !== listener.observerId) continue;
        const code = reason.sources[0];
        if (code && reason.detailLevel !== "none")
          add(
            reason.observerId,
            reason.heardIn ?? spaceId,
            code,
            reason.detailLevel,
            modality,
            cues,
          );
      }
    }
  }
  if (typeof source === "string") {
    const heated = state.entities.find((entity) => entity.objectId === source);
    if (heated && exposed(heated) && elements.things[source]?.heat === "burning")
      sense(heated.spaceId, source, fire);
    return result;
  }
  const consumed = new Set(
    source.flatMap((change) => (change.kind === "burned" ? [change.objectId] : [])),
  );
  if (elements.fire)
    for (const entity of state.entities) {
      if (
        exposed(entity) &&
        (elements.things[entity.objectId]?.heat === "burning" || consumed.has(entity.objectId))
      )
        sense(entity.spaceId, entity.objectId, fire);
    }
  for (const [spaceId, depth] of elements.water)
    if (depth === "deep" || depth === "shallow") sense(spaceId, undefined, water);
  return result;
}
