import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import {
  decideVisitorMedia,
  mediaModality,
  perceiveVisitorUse,
  usableCondition,
  usableProperty,
  type VisitorMediaFact,
  validSpeechText,
} from "@clockgrove/kernel";
import type { StoredEvent } from "../../journal-reader.js";
import { computePayloadHash } from "../../journal-verification.js";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import { refused, withPerceptions } from "../act.js";
import type { VisitorFamily } from "../family.js";
import { thing as actThing } from "../handling.js";
import { offer, offersFrom } from "../offers.js";
import { holdsOnly, joined, MEDIA_ITEM_ID, textsIn } from "../reading.js";
import { atRecordedTime } from "../recorded.js";

export const VISITOR_PLAY = "visitor.play";
export const VISITOR_MEDIA = "visitor.media";

declare module "../family.js" {
  interface VisitorFamilies {
    playing: { readonly play: { readonly target: string } };
  }
}

export type VisitorMediaPayload = VisitorMediaFact & { readonly spaceId: SpaceId };

export function decodeVisitorMedia(event: unknown): VisitorMediaPayload {
  if (!event || typeof event !== "object" || !("payload" in event) || !("payloadHash" in event))
    throw new PartitionStateIntegrityError("malformed-document");
  const { payload, payloadHash } = event;
  if (
    !payload ||
    typeof payload !== "object" ||
    !("objectId" in payload) ||
    !("spaceId" in payload) ||
    !("kind" in payload) ||
    (payload.kind !== "recording" && payload.kind !== "photograph" && payload.kind !== "film")
  )
    throw new PartitionStateIntegrityError("malformed-document");
  // A brought thing's play names its media item, never its words.
  if ("mediaId" in payload) {
    if (
      typeof payload.mediaId !== "string" ||
      !MEDIA_ITEM_ID.test(payload.mediaId) ||
      Object.keys(payload).length !== 4 ||
      computePayloadHash(payload) !== payloadHash
    )
      throw new PartitionStateIntegrityError("malformed-document");
    return {
      objectId: decodeOpaqueId(payload.objectId, "ObjectId"),
      spaceId: decodeOpaqueId(payload.spaceId, "SpaceId"),
      kind: payload.kind,
      mediaId: payload.mediaId,
    };
  }
  if (
    !("text" in payload) ||
    typeof payload.text !== "string" ||
    payload.text.trim() === "" ||
    payload.text.length > 4000 ||
    Object.keys(payload).length !== ("assetId" in payload ? 5 : 4) ||
    ("assetId" in payload && typeof payload.assetId !== "string") ||
    computePayloadHash(payload) !== payloadHash
  )
    throw new PartitionStateIntegrityError("malformed-document");
  const { kind, text } = payload;
  return {
    objectId: decodeOpaqueId(payload.objectId, "ObjectId"),
    spaceId: decodeOpaqueId(payload.spaceId, "SpaceId"),
    kind,
    text,
    ...("assetId" in payload && { assetId: payload.assetId as string }),
  };
}

/** Command and inspection surfaces carry only what kind of medium was played. */
export function mediaReceipt(event: StoredEvent): StoredEvent {
  const payload = { kind: decodeVisitorMedia(event).kind };
  return { ...event, payload, payloadHash: computePayloadHash(payload) };
}

export const playingFamily: VisitorFamily<"playing"> = {
  id: "playing",
  commands: [VISITOR_PLAY],
  events: [VISITOR_MEDIA],
  perceivedEvents: [VISITOR_MEDIA],
  perceived: true,
  decode({ payload }) {
    const { target } = payload;
    return holdsOnly(payload, "target") && validSpeechText(target)
      ? joined({ play: { target } })
      : undefined;
  },
  offers: offersFrom(({ things, state }) =>
    things.flatMap(({ id, name, item, entity }) => {
      const media = usableProperty(state, item, "media");
      return media && !usableCondition(state, entity)?.broken
        ? [
            offer(
              { kind: "play", target: id },
              `${media.kind === "photograph" ? "look closely at" : "play"} ${name}`,
              VISITOR_PLAY,
              { target: id },
            ),
          ]
        : [];
    }),
  ),
  reads: ({ payload }) => ({ named: textsIn(payload) }),
  run(act, { play }) {
    const { state, spaceId, commandId } = act;
    const played = decideVisitorMedia(act.policy, act.current, act, play.target);
    if (!played.ok) return refused(played);
    const { objectId, kind, text, assetId, mediaId } = played.media;
    const append = act.append(
      VISITOR_MEDIA,
      mediaId !== undefined
        ? { objectId, spaceId, kind, mediaId }
        : { objectId, spaceId, kind, text, ...(assetId !== undefined && { assetId }) },
      {
        receipt: {
          actText: `You ${kind === "photograph" ? "looked at" : "played"} ${actThing(act, objectId)}.`,
        },
      },
    );
    return withPerceptions(act, append, state, (policy, options) =>
      perceiveVisitorUse(
        state,
        {
          eventId: act.eventId,
          commandId,
          targetId: objectId,
          spaceId,
          type: VISITOR_MEDIA,
          modality: mediaModality(kind),
        },
        policy,
        options,
      ),
    );
  },
  recover(event) {
    const { objectId, spaceId, kind } = decodeVisitorMedia(event);
    const { eventId, commandId } = event;
    return atRecordedTime(event, (state, policy, options) =>
      perceiveVisitorUse(
        state,
        {
          commandId,
          eventId,
          targetId: objectId,
          spaceId,
          type: VISITOR_MEDIA,
          modality: mediaModality(kind),
        },
        policy,
        options,
      ),
    );
  },
  receipt: mediaReceipt,
};
