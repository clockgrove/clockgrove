// What a player who just viewed or played a photo or recording may open of it (issue 1931): a link
// to the file at the media desk that works for a few minutes, for one that was brought, or the
// asset the pack's author put there. Its words always come with the play itself, so whenever the
// file can't be shown, the answer says why in plain words and nothing is lost.

import { MEDIA_REFUSAL_SENTENCES, type MediaEntitlements } from "@clockgrove/contracts";
import type { DeskAccess, MediaWorld } from "./media-desk.js";

/** How long after a play its player may ask to open the file; the desk's links last as long. */
export const OPEN_WITHIN_S = 300;
// Decision: the player waits at most 10 s for the desk to sign a link, then has the words alone.
const LINK_TIMEOUT_MS = 10_000;

const KINDS = { photograph: "picture", recording: "voice", film: "video" } as const;

/** What was opened: a brought item at the desk, the pack's own asset, or neither, words alone. */
export interface Openable {
  readonly kind: keyof typeof KINDS;
  readonly mediaId?: string | undefined;
  readonly assetId?: string | undefined;
}

export type MediaOpening = { readonly kind: (typeof KINDS)[keyof typeof KINDS] } & (
  | { readonly file: { readonly url: string; readonly expiresInS: number } }
  | { readonly assetId: string }
  | { readonly reason: string }
);

/** The player's play ran out, was not theirs, or its item was deleted since. */
export const NOT_OPENED = {
  error: "media_not_opened",
  reason: "There is nothing to open here now. View or play it again, if it is still there.",
} as const;

const WORDS_ONLY = "There is no file to open here: what it holds comes to you in words.";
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
  const kind = KINDS[media.kind];
  const allowed = entitlements[kind];
  if (!allowed.allowed) return { kind, reason: MEDIA_REFUSAL_SENTENCES[allowed.reason] };
  if (media.mediaId !== undefined) {
    const file = desk && (await deskLink(desk, world, sender, media.mediaId));
    return file ? { kind, file } : { kind, reason: NO_LINK };
  }
  return media.assetId === undefined
    ? { kind, reason: WORDS_ONLY }
    : { kind, assetId: media.assetId };
}
