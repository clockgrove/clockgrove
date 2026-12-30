import type { ObjectId } from "@clockgrove/contracts";
import { burnedReason, isAsh, usableCondition, usableProperty } from "../ash.js";
import type { VisitorFamily } from "../family.js";
import { visitorDark } from "../light.js";
import type { VisitorMap } from "../map.js";
import type { MobilityState } from "../possessions.js";
import { mediumNeedsSight, resolveVisitorTarget, visitorPlayersInReach } from "../reach.js";
import { visitorHandle, visitorItem, visitorItemById, visitorItemsOf } from "../things.js";

type Here = Parameters<typeof resolveVisitorTarget>[2];
type Media = NonNullable<VisitorMap["entities"][number]["media"]>;

/** What was played: the pack's own words, or a brought thing's media item and never its words. */
export type VisitorMediaFact = {
  readonly objectId: ObjectId;
  readonly kind: Media["kind"];
} & (
  | { readonly text: string; readonly assetId?: string; readonly mediaId?: undefined }
  | { readonly mediaId: string; readonly text?: undefined; readonly assetId?: undefined }
);

/** The acts that leave a thing where another can find it, or bring it into the world. */
export type LeavingAct = "brought" | "drop" | "placeInContainer" | "give" | "recalled";
const LEFT: Readonly<Record<LeavingAct, (thing: string) => string>> = {
  brought: (thing) => `brought ${thing} into the world`,
  drop: (thing) => `put ${thing} down`,
  placeInContainer: (thing) => `put ${thing} away`,
  give: (thing) => `gave ${thing} away`,
  recalled: (thing) => `called ${thing} back to where it began`,
};

/** Who left a thing and when, as a sentence; with no recorded act, the author's own placing of it. */
export function leftSentence(
  thing: string,
  left?: { readonly act: LeavingAct; readonly who: string; readonly when: string },
): string {
  return left === undefined
    ? `Nobody has put ${thing} down since the world began: its author put it there.`
    : `${left.who} ${LEFT[left.act](thing)} on ${left.when}.`;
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
  if (isAsh(current.state, objectId))
    return { ok: false, code: "not-media", reason: burnedReason } as const;
  const media = usableProperty(current.state, visitorItemById(policy, objectId), "media");
  if (!media)
    return {
      ok: false,
      code: "not-media",
      reason: "There is nothing to play, view or watch there.",
    } as const;
  const works = (id: string) => {
    const condition = usableCondition(
      current.state,
      current.state.entities.find((entity) => entity.objectId === id),
    );
    return !isAsh(current.state, id) && !condition?.broken && !condition?.consumed;
  };
  if (!works(objectId))
    return { ok: false, code: "unplayable", reason: "It no longer works." } as const;
  if (media.playerId !== undefined || media.needsPlayer) {
    const players =
      media.playerId !== undefined
        ? visitorItemsOf(policy, [media.playerId])
        : visitorPlayersInReach(policy, current, visitor);
    const playable = players.some((player) => {
      const reached = resolveVisitorTarget(policy, current, visitor, visitorHandle(policy, player));
      return reached.ok && reached.objectId === player.id && works(player.id);
    });
    if (!playable) {
      // Name the player only as this visitor's senses show it: never an undiscovered private name.
      const lit = !visitorDark(policy, visitor.spaceId, current.state, visitor.senses);
      const [player] = players;
      const shown =
        media.playerId !== undefined && player && visitorItem(policy, visitor, player, lit)?.name;
      return {
        ok: false,
        code: "no-player",
        reason: `You need a working ${shown || "player"} within reach.`,
      } as const;
    }
  }
  if (
    mediumNeedsSight(media) &&
    visitorDark(policy, visitor.spaceId, current.state, visitor.senses)
  )
    return { ok: false, code: "too-dark", reason: "It is too dark to make it out." } as const;
  const fact: VisitorMediaFact =
    media.mediaId !== undefined
      ? { objectId, kind: media.kind, mediaId: media.mediaId }
      : {
          objectId,
          kind: media.kind,
          text: media.transcript ?? media.description ?? "",
          ...(media.assetId === undefined ? {} : { assetId: media.assetId }),
        };
  return { ok: true, media: fact } as const;
}

declare module "../family.js" {
  interface VisitorFamilies {
    playing: true;
  }
}

export const playingFamily: VisitorFamily<"playing"> = { id: "playing", lengths: { play: 60_000 } };
