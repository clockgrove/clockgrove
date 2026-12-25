// What a player who just viewed or played a photo or recording may open of it (issue 1931): a link
// to the file at the media desk that works for a few minutes, for one that was brought, or the
// asset the pack's author put there. All its words come with the answer, read from the play itself, so
// whenever the file can't be shown, it says why in plain words and nothing is lost.

import { MEDIA_REFUSAL_SENTENCES, type MediaEntitlements } from "@clockgrove/contracts";
import type { DeskAccess, MediaWorld } from "./media-desk.js";

/** How long after a play its player may ask to open the file; the desk's links last as long. */
export const OPEN_WITHIN_S = 300;
// Decision: the player waits at most 10 s for the desk to sign a link, then has the words alone.
const LINK_TIMEOUT_MS = 10_000;

/** The media kind each medium is, as the world allows and grants them. */
export const MEDIUM_KINDS = { photograph: "picture", recording: "voice", film: "video" } as const;

/**
 * What was played: its words, and a brought item at the desk that the player may open, the pack's
 * own asset, or neither. `late`: too long ago to open any file of it now.
 */
export interface Openable {
  readonly kind: keyof typeof MEDIUM_KINDS;
  readonly words: string;
  readonly late: boolean;
  readonly mediaId?: string | undefined;
  readonly assetId?: string | undefined;
}

export type MediaOpening = {
  readonly kind: (typeof MEDIUM_KINDS)[keyof typeof MEDIUM_KINDS];
  readonly words: string;
} & (
  | { readonly file: { readonly url: string; readonly expiresInS: number } }
  | { readonly assetId: string }
  | { readonly reason: string }
);

/** The play was not the player's, or its item was deleted since. */
export const NOT_OPENED = {
  error: "media_not_opened",
  reason: "There is nothing to open here now. View or play it again, if it is still there.",
} as const;

const WORDS_ONLY = "There is no file for you to open here: what it holds comes to you in words.";
const TOO_LATE =
  "You viewed or played it too long ago to open its file now. View or play it again, if it is still there.";
/** The desk or the world gave no link this time. */
export const NO_LINK = "The file can't be opened just now, so it comes to you in words.";

/** The desk's own short-lived link to an item it keeps; undefined when it gives none. */
async function deskLink(desk: DeskAccess, world: MediaWorld, sender: string, item: string) {
  const request = await desk.signer.request(world, "link", sender, item);
  try {
    const answer = await desk.fetch(`${desk.url}/links`, {
      method: "POST",
      headers: { authorization: `Bearer ${request}` },
      signal: AbortSignal.timeout(LINK_TIMEOUT_MS),
    });
    if (answer.status !== 200) return undefined;
    const { url, expiresInS } = (await answer.json()) as Record<string, unknown>;
    if (typeof url !== "string" || typeof expiresInS !== "number") return undefined;
    return { url, expiresInS };
  } catch {
    // Unreachable, timed out or not JSON: no link.
    return undefined;
  }
}

/** What `sender` may open of `media` under `entitlements`, or why they have only its words. */
export async function mediaOpening(
  media: Openable,
  entitlements: MediaEntitlements,
  desk: DeskAccess | undefined,
  world: MediaWorld,
  sender: string,
): Promise<MediaOpening> {
  const { mediaId, assetId, words, late } = media;
  const kind = MEDIUM_KINDS[media.kind];
  const allowed = entitlements[kind];
  const only = (reason: string) => ({ kind, words, reason });
  if (!allowed.allowed) return only(MEDIA_REFUSAL_SENTENCES[allowed.reason]);
  if (mediaId === undefined && assetId === undefined) return only(WORDS_ONLY);
  if (late) return only(TOO_LATE);
  if (mediaId === undefined) return { kind, words, assetId: assetId! };
  const file = desk && (await deskLink(desk, world, sender, mediaId));
  return file ? { kind, words, file } : only(NO_LINK);
}
