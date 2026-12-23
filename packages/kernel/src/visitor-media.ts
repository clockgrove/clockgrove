import type { ObjectId } from "@clockgrove/contracts";
import type { MobilityState } from "./mobility.js";
import {
  mediumNeedsSight,
  resolveVisitorTarget,
  visitorDark,
  visitorHandle,
  visitorItem,
} from "./visitor-senses.js";
import type { VisitorMap } from "./visitors.js";

type Here = Parameters<typeof resolveVisitorTarget>[2];
type Media = NonNullable<VisitorMap["entities"][number]["media"]>;

export interface VisitorMediaFact {
  readonly objectId: ObjectId;
  readonly kind: Media["kind"];
  readonly text: string;
  readonly assetId?: string;
}

/** The sense a found medium reaches bystanders through. */
export function mediaModality(kind: Media["kind"]): "sound" | "sight" {
  return kind === "recording" ? "sound" : "sight";
}

/** Play a recording, view a photograph or watch a film within the visitor's reach. */
export function decideVisitorMedia(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
  target: string,
) {
  const resolved = resolveVisitorTarget(policy, current, visitor, target);
  if (!resolved.ok) return resolved;
  const { objectId } = resolved;
  const media = policy.entities.find((item) => item.id === objectId)?.media;
  if (!media)
    return {
      ok: false,
      code: "not-media",
      reason: "There is nothing to play, view or watch there.",
    } as const;
  const works = (id: string) => {
    const condition = current.state.entities.find((entity) => entity.objectId === id)?.useCondition;
    return !condition?.broken && !condition?.consumed;
  };
  if (!works(objectId))
    return { ok: false, code: "unplayable", reason: "It no longer works." } as const;
  if (media.playerId !== undefined) {
    const player = policy.entities.find((item) => item.id === media.playerId);
    const reached =
      player && resolveVisitorTarget(policy, current, visitor, visitorHandle(policy, player));
    if (!reached?.ok || reached.objectId !== media.playerId || !works(media.playerId)) {
      // Name the player only as this visitor's senses show it: never an undiscovered private name.
      const lit = !visitorDark(policy, visitor.spaceId, current.state, visitor.senses);
      const shown = player && visitorItem(policy, visitor, player, lit)?.name;
      return {
        ok: false,
        code: "no-player",
        reason: `You need a working ${shown ?? "player"} within reach.`,
      } as const;
    }
  }
  if (
    mediumNeedsSight(media) &&
    visitorDark(policy, visitor.spaceId, current.state, visitor.senses)
  )
    return { ok: false, code: "too-dark", reason: "It is too dark to make it out." } as const;
  const fact: VisitorMediaFact = {
    objectId,
    kind: media.kind,
    text: media.transcript ?? media.description ?? "",
    ...(media.assetId === undefined ? {} : { assetId: media.assetId }),
  };
  return { ok: true, media: fact } as const;
}
