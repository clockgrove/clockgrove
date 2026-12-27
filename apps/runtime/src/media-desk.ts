// The world's side of the optional media desk (issue 1926; docs/protocols/media-desk.md). A photo or
// recording comes in on a request of the player's own (issue 2228): the world checks who sends it,
// passes the bytes to the desk as they arrive, with a one-use request signed by its Ed25519 key, and
// keeps no copy. It accepts only a receipt the desk signed for this world and this sender, and keeps
// the item's id, kind and words. Before a player's first file it shows them what happens to it and
// takes their yes, and it records each upload so the player alone can follow it (issue 1929).

import { Buffer } from "node:buffer";
import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  type BringingView,
  CLIENT_PRESENTS,
  type ClientPresents,
  ContractDecodeError,
  decodeBrowserScope,
  decodeOpaqueId,
  exactKeys,
  literal,
  literalVersion,
  MAX_SHOWN_BYTES,
  MEDIA_KINDS,
  MEDIA_REFUSAL_SENTENCES,
  type MediaEntitlements,
  type MediaPresentation,
  mediaEntitlements,
  type MediaKind as PresentationKind,
  record,
  string,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type DeletableMedia,
  MEDIA_ITEM_LOCK,
  type MediaDeletionScope,
  type PostgreSqlClient,
  withClientTransaction,
} from "@clockgrove/persistence";
import { importJWK, type JWK, jwtVerify, SignJWT } from "jose";
import { now as wallClock } from "./clock.js";
import type { RuntimeScope } from "./types.js";

const DESK = "clockgrove-media-desk";
const ALG = "EdDSA";
/** How long an upload the desk hasn't answered keeps its place, and how long a media pass lives. */
const UPLOAD_LIFETIME_S = 600;
const REQUEST_LIFETIME_S = 300;
// Decision: 10 MiB of AAC at 24 kbps is under an hour, and an hour of speech is under 10,000 words.
export const MAX_WORDS = 65_536;
// A receipt carries the words, base64url-encoded, beside a few short claims.
const MAX_RECEIPT_LENGTH = 4 * MAX_WORDS * 2;
const MAX_GONE_LENGTH = 4096;
/** The most items the desk compares in one request. */
const COMPARED_AT_ONCE = 50;
// The desk's item ids are crypto.randomUUID values.
const ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
// The desk answers an erase within its own deadline; the world gives up a little after.
const ERASE_TIMEOUT_MS = 30_000;
// Decision: a player asking how their file's check went waits at most 10 s for the desk's answer,
// one store read there; a desk that takes longer reads as unreachable, and they ask again.
const ANSWER_TIMEOUT_MS = 10_000;
// Decision: the desk gives one file 60 s from the world's request to its verdict; the world gives up
// a little after.
const INTAKE_TIMEOUT_MS = 75_000;
// Decision: a check usually ends in seconds. A sender waits at most 20 s for it once their whole file
// is with the desk, within the minute most apps wait for a tool; after that they ask again.
const VERDICT_TIMEOUT_MS = 20_000;
/** The most bytes the desk takes of a kind (`MAX_BYTES` in apps/media-desk/src/desk.ts). */
export const MAX_SENT_BYTES = { photo: 25 * 1024 * 1024, sound: 10 * 1024 * 1024 } as const;
// Decision: a Settings read waits on the optional desk no longer than this; the desk checks its
// budget again before it makes anything, so a read that could not ask lets nothing past it.
const BUDGET_TIMEOUT_MS = 2_000;

export type MediaKind = "photo" | "sound";
export type WorldMode = "invited" | "open";
/** What the desk may keep of an item, from the world's bringing rules: its file, or only words. */
export type MediaKeep = "file" | "words";
/** The author's optional filters, signed into each intake request: `words` null when bad language is off. */
export interface MediaFilters {
  readonly violence: boolean;
  readonly hate: boolean;
  readonly words: readonly string[] | null;
}

/** The world's `MEDIA_DESK` and `MEDIA_DESK_SIGNING_JWK`, read and checked. */
export interface MediaDeskConfig {
  readonly url: string;
  readonly deskKey: JWK;
  readonly worldKey: JWK;
}

const base64urlKey = /^[A-Za-z0-9_-]{43}$/u;
function ed25519(value: unknown, withPrivate: boolean): JWK | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const key = value as Record<string, unknown>;
  const names = withPrivate ? ["crv", "d", "kty", "x"] : ["crv", "kty", "x"];
  if (Object.keys(key).sort().join() !== names.join()) return;
  if (key.kty !== "OKP" || key.crv !== "Ed25519") return;
  if (typeof key.x !== "string" || !base64urlKey.test(key.x)) return;
  if (withPrivate && (typeof key.d !== "string" || !base64urlKey.test(key.d))) return;
  return key as JWK;
}

function deskUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return;
  const url = new URL(value);
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return;
  if (url.username || url.password || url.search || url.hash) return;
  return url.href.replace(/\/$/u, "");
}

/**
 * Unset or empty, the desk is off. Anything else must be a whole, valid configuration, or the desk
 * reads as `invalid` and every media route answers as if it were off.
 */
export function mediaDeskConfig(
  setting: string | undefined,
  signingKey: string | undefined,
): MediaDeskConfig | "invalid" | undefined {
  if (!setting) return;
  try {
    const value = JSON.parse(setting) as unknown;
    if (typeof value !== "object" || value === null) return "invalid";
    const { url, publicKey, ...rest } = value as Record<string, unknown>;
    const deskKey = ed25519(publicKey, false);
    const worldKey = ed25519(JSON.parse(signingKey ?? "null"), true);
    const origin = deskUrl(url);
    if (Object.keys(rest).length || !deskKey || !worldKey || !origin) return "invalid";
    return { url: origin, deskKey, worldKey };
  } catch {
    return "invalid";
  }
}

type TranscriptTimes = readonly (readonly [offset: number, startMs: number, endMs: number])[];

function validTimes(value: unknown, words: string): value is TranscriptTimes {
  if (!Array.isArray(value)) return false;
  let offset = 0;
  let previousStart = 0;
  for (const part of value) {
    if (!Array.isArray(part) || part.length !== 3 || !part.every(Number.isSafeInteger))
      return false;
    const [next, start, end] = part;
    if (
      next <= offset ||
      next > words.length ||
      !words.slice(offset, next).trim() ||
      /[\uD800-\uDBFF]/u.test(words.charAt(next - 1)) ||
      start < previousStart ||
      end <= start
    )
      return false;
    offset = next;
    previousStart = start;
  }
  return offset === words.length;
}

export interface MediaReceipt {
  readonly times?: TranscriptTimes;
  readonly item: string;
  readonly kind: MediaKind;
  /** `words`: the desk kept no file and confirmed every copy erased. */
  readonly keep: MediaKeep;
  readonly words: string;
}

export class MediaReceiptRefusedError extends Error {}

/** The world a token is signed for or checked against. */
// Expiry retains the issuer digest even when the world's own keys are gone.
type DeskWorld = MediaWorld | { digest: string };

export interface MediaWorld {
  readonly tenantId: string;
  readonly worldId: string;
}

/**
 * The world's name to the desk: its runtime origin and a digest of its tenant and world ids, so a
 * receipt for one world is never accepted by another, even one with the same origin and key. The
 * digest keeps it within the desk's 256-character claim limit whatever the ids' length.
 */
export async function worldIssuer(origin: string, world: MediaWorld): Promise<string> {
  return `${origin}#world-${await worldDigest(world)}`;
}

/** The digest of a world's tenant and world ids that `worldIssuer` names it by. */
export async function worldDigest(world: MediaWorld): Promise<string> {
  const bytes = new TextEncoder().encode(`${world.tenantId}\0${world.worldId}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The desk's word that it no longer keeps an item. */
export interface MediaGoneMessage {
  /** The world's `worldDigest`. */
  readonly world: string;
  readonly sender: string;
  readonly item: string;
}

/** Signs what the world asks of the desk and checks what the desk hands back. */
export interface MediaDeskSigner {
  /** Passes the desk one file of the sender's; its `jti` is `id`, the upload the world records. */
  intake(
    world: MediaWorld,
    sender: string,
    kind: MediaKind,
    mode: WorldMode,
    keep: MediaKeep,
    filters: MediaFilters,
    id: string,
  ): Promise<string>;
  request(
    world: DeskWorld,
    purpose: "file" | "erase" | "asset",
    sender: string,
    item: string,
  ): Promise<string>;
  /** The kinds a Settings read allowed the sender, for the desk to check before it makes any. */
  pass(world: MediaWorld, sender: string, media: readonly string[]): Promise<string>;
  /** Asks the desk whether the owner's budget is spent. */
  budget(world: MediaWorld, sender: string): Promise<string>;
  /** Asks the desk what it answered the sender's file on the intake request `upload`. */
  answer(world: DeskWorld, sender: string, upload: string): Promise<string>;
  /** Asks the desk for the next page under this runtime origin. */
  inventory(): Promise<string>;
  /** Asks the desk which of the world's items it no longer keeps. */
  compare(world: MediaWorld): Promise<string>;
  /** The desk's signed message that an item is gone; undefined for anything else. */
  gone(token: string): Promise<MediaGoneMessage | undefined>;
  /** The desk's receipt for this world and sender. */
  receipt(world: MediaWorld, token: string, sender: string): Promise<MediaReceipt>;
}

/** `origin` is the world's runtime origin, named with each world in what it signs and requires. */
export function mediaDeskSigner(
  config: MediaDeskConfig,
  origin: string,
  now: () => number = wallClock,
): MediaDeskSigner {
  const worldKey = importJWK(config.worldKey, ALG);
  const deskKey = importJWK(config.deskKey, ALG);
  const sign = async (
    world: DeskWorld | undefined,
    typ: string,
    claims: Record<string, unknown>,
    sender: string,
    lifetimeS: number,
    jti: string = crypto.randomUUID(),
  ) => {
    const iat = Math.floor(now() / 1000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: ALG, typ })
      .setIssuer(
        !world
          ? origin
          : "digest" in world
            ? origin + "#world-" + world.digest
            : await worldIssuer(origin, world),
      )
      .setAudience(DESK)
      .setSubject(sender)
      .setIssuedAt(iat)
      .setExpirationTime(iat + lifetimeS)
      .setJti(jti)
      .sign(await worldKey);
  };
  return {
    intake: (world, sender, kind, mode, keep, filters, id) =>
      sign(
        world,
        "media-intake+jwt",
        { kind, mode, keep, filters: { ...filters } },
        sender,
        REQUEST_LIFETIME_S,
        id,
      ),
    request: (world, purpose, sender, item) =>
      sign(world, `media-${purpose}+jwt`, { item }, sender, REQUEST_LIFETIME_S),
    // A client reads its settings again within a pass's life.
    pass: (world, sender, media) =>
      sign(world, "media-pass+jwt", { media: media.join(" ") }, sender, UPLOAD_LIFETIME_S),
    budget: (world, sender) => sign(world, "media-budget+jwt", {}, sender, REQUEST_LIFETIME_S),
    answer: (world, sender, upload) =>
      sign(world, "media-answer+jwt", { upload }, sender, REQUEST_LIFETIME_S),
    inventory: () => sign(undefined, "media-inventory+jwt", {}, "world", REQUEST_LIFETIME_S),
    compare: (world) => sign(world, "media-compare+jwt", {}, "world", REQUEST_LIFETIME_S),
    async gone(token) {
      if (token.length > MAX_GONE_LENGTH) return undefined;
      let payload: Record<string, unknown>;
      try {
        ({ payload } = await jwtVerify(token, await deskKey, {
          algorithms: [ALG],
          typ: "media-gone+jwt",
          issuer: DESK,
          requiredClaims: ["iat", "exp"],
          maxTokenAge: REQUEST_LIFETIME_S,
          currentDate: new Date(now()),
        }));
      } catch {
        return undefined;
      }
      const { aud, sub: sender, item } = payload;
      const names = Object.keys(payload).sort().join();
      const named = `${origin}#world-`;
      if (
        names !== "aud,exp,iat,iss,item,jti,sub" ||
        typeof aud !== "string" ||
        !aud.startsWith(named) ||
        typeof sender !== "string" ||
        typeof item !== "string" ||
        !ITEM_ID.test(item)
      )
        return undefined;
      return { world: aud.slice(named.length), sender, item };
    },
    async receipt(world, token, sender) {
      if (token.length > MAX_RECEIPT_LENGTH) throw new MediaReceiptRefusedError("too long");
      let payload: Record<string, unknown>;
      try {
        ({ payload } = await jwtVerify(token, await deskKey, {
          algorithms: [ALG],
          typ: "media-receipt+jwt",
          issuer: DESK,
          audience: await worldIssuer(origin, world),
          subject: sender,
          requiredClaims: ["iat", "exp"],
          currentDate: new Date(now()),
        }));
      } catch {
        throw new MediaReceiptRefusedError("not the desk's receipt for this sender");
      }
      const { item, kind, keep, words, times } = payload;
      const names = Object.keys(payload).sort().join();
      if (
        names !==
          (times === undefined
            ? "aud,exp,iat,iss,item,keep,kind,sub,words"
            : "aud,exp,iat,iss,item,keep,kind,sub,times,words") ||
        typeof item !== "string" ||
        !ITEM_ID.test(item) ||
        (kind !== "photo" && kind !== "sound") ||
        (keep !== "file" && keep !== "words") ||
        typeof words !== "string" ||
        words.length === 0 ||
        words.length > MAX_WORDS
      )
        throw new MediaReceiptRefusedError("unexpected claims");
      if (times === undefined) return { item, kind, keep, words };
      if (kind !== "sound" || !validTimes(times, words))
        throw new MediaReceiptRefusedError("invalid transcript times");
      return { item, kind, keep, words, times };
    },
  };
}

/**
 * An item's state in the world: `kept`, the desk keeps its file; `words`, the world keeps its words
 * and the desk erased the file; `erased`, a marker that the item is gone, so a receipt for it is
 * never accepted again.
 */
export type MediaItemState = "kept" | "words" | "erased";

export interface MediaItem extends MediaReceipt {
  readonly state: MediaItemState;
  /** Being erased, as a torn thing's item is: nobody reads its words or opens its file any more. */
  readonly closed?: true;
}

// A receipt lives 7 days from before its item's erase; the marker outlives it, with a day to spare.
const ERASED_MARKER_DAYS = 8;

/** What the world keeps of a sender's items: id, kind and words, never the file. */
export interface MediaItems {
  /**
   * Keeps a receipt's item in `state` unless the world has it already, and answers the state it
   * has. With `room`, an item the world doesn't have yet is kept only if the caller may still
   * bring one of its kind, counted as for a send with `room.upload`'s place free for it, and the
   * count and the record are one step; otherwise nothing is recorded and the answer says why.
   */
  keep(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    receipt: MediaReceipt,
    state: "kept" | "words",
    room?: { readonly limits: MediaLimits; readonly upload: string },
  ): Promise<MediaItemState | MediaSendRefusal>;
  /** The caller's item. */
  find(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    item: string,
  ): Promise<MediaItem | undefined>;
  /**
   * Records that the desk erased an item's file: `words` keeps the words of a `kept` or absent
   * item and leaves a `words` or `erased` one as it is, `erased` replaces whatever the world had
   * with the marker. Writes to one item run one at a time, with `keep`'s, so the later one wins.
   */
  settle(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    item: MediaReceipt,
    state: "words" | "erased",
  ): Promise<void>;
}

/** A kind's limits from the world's bringing rules, as the deployment's cap lowers them. */
export interface MediaLimits {
  readonly perVisitor: number;
  readonly worldTotal: number;
}

/**
 * One lock per world and kind, held to the end of the transaction: a new upload and a new item of
 * the kind are counted one at a time, so two can't both take the last place.
 */
async function lockKind(client: PostgreSqlClient, scope: RuntimeScope, kind: MediaKind) {
  await client.query(
    "SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended('media_desk_tickets' || '/' || $1 || '/' || $2 || '/' || $3, 1929))",
    [scope.tenantId, scope.worldId, kind],
  );
}

/**
 * Why the caller has no room for one more of a kind, under `lockKind`: muted, or the player's or
 * the world's limit full. `upload`, one of the caller's still being checked, is the place the
 * new one takes, so it isn't counted against it.
 */
async function noRoom(
  client: PostgreSqlClient,
  scope: RuntimeScope,
  kind: MediaKind,
  limits: MediaLimits,
  upload?: string,
): Promise<MediaSendRefusal | undefined> {
  const world = [scope.tenantId, scope.worldId, kind];
  const { rows } = await client.query("SELECT clockgrove.media_desk_room($1,$2,$3) AS room", world);
  const room = (rows[0] as { room: { muted: boolean; mine: number; world: number } | null }).room;
  if (room === null) throw new Error("media desk room unavailable");
  if (room.muted) return "player_muted";
  const own =
    upload === undefined
      ? 0
      : (
          await client.query(
            `SELECT 1 AS own FROM clockgrove.media_desk_tickets WHERE tenant_id=$1 AND world_id=$2
               AND kind=$3 AND ticket_id=$4 AND state='checking' AND expires_at > statement_timestamp()`,
            [...world, upload],
          )
        ).rows.length;
  if (room.mine - own >= limits.perVisitor) return "player_limit";
  if (room.world - own >= limits.worldTotal) return "world_limit";
  return undefined;
}

/** The items in the world's PostgreSQL; the table's policy shows each sender only their own. */
export class PostgreSqlMediaItems implements MediaItems {
  constructor(private readonly client: PostgreSqlClient) {}

  /**
   * Every write to an item takes the item's lock first, held to the end of its transaction, so
   * writes to one item run one after another even while it has no row yet: a registration whose
   * insert is still uncommitted can't slip between a downgrade's delete and its insert, and the
   * later of the two, the stricter state, is what stays.
   */
  private async lockItem(scope: RuntimeScope, item: string): Promise<void> {
    await this.client.query(`SELECT 1 AS locked FROM pg_advisory_xact_lock(${MEDIA_ITEM_LOCK})`, [
      scope.tenantId,
      scope.worldId,
      item,
    ]);
  }

  async keep(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    receipt: MediaReceipt,
    state: "kept" | "words",
    room?: { readonly limits: MediaLimits; readonly upload: string },
  ): Promise<MediaItemState | MediaSendRefusal> {
    return withClientTransaction(this.client, { authorization }, async () => {
      // The kind's lock before the item's, as everywhere, so the count and the insert are one step.
      if (room !== undefined) await lockKind(this.client, scope, receipt.kind);
      await this.lockItem(scope, receipt.item);
      if (room !== undefined) {
        const { rows } = await this.client.query(
          "SELECT 1 AS held FROM clockgrove.media_desk_items WHERE tenant_id=$1 AND world_id=$2 AND item_id=$3",
          [scope.tenantId, scope.worldId, receipt.item],
        );
        const refusal =
          rows.length === 0
            ? await noRoom(this.client, scope, receipt.kind, room.limits, room.upload)
            : undefined;
        if (refusal !== undefined) return refusal;
      }
      await this.client.query(
        `INSERT INTO clockgrove.media_desk_items
           (tenant_id,world_id,item_id,principal_id,kind,words,state,times)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
        [
          scope.tenantId,
          scope.worldId,
          receipt.item,
          authorization.principalId,
          receipt.kind,
          receipt.words,
          state,
          receipt.times ? JSON.stringify(receipt.times) : null,
        ],
      );
      const { rows } = await this.client.query(
        "SELECT state FROM clockgrove.media_desk_items WHERE tenant_id=$1 AND world_id=$2 AND item_id=$3",
        [scope.tenantId, scope.worldId, receipt.item],
      );
      return (rows[0] as { state?: MediaItemState } | undefined)?.state ?? "erased";
    });
  }

  async find(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    item: string,
  ): Promise<MediaItem | undefined> {
    const { rows } = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      () =>
        this.client.query(
          `SELECT kind, words, times, state, clockgrove.media_desk_closed(tenant_id, world_id, item_id) AS closed
             FROM clockgrove.media_desk_items WHERE tenant_id=$1 AND world_id=$2 AND item_id=$3`,
          [scope.tenantId, scope.worldId, item],
        ),
    );
    const row = rows[0] as
      | {
          kind: MediaKind;
          words: string | null;
          times: unknown;
          state: MediaItemState;
          closed: boolean;
        }
      | undefined;
    // Only a `kept` item has a file at the desk.
    return (
      row && {
        item,
        kind: row.kind,
        keep: row.state === "kept" ? "file" : "words",
        words: row.words ?? "",
        ...(row.words && validTimes(row.times, row.words) && { times: row.times }),
        state: row.state,
        ...(row.closed && { closed: true as const }),
      }
    );
  }

  // The runtime role can't change a row, so each is a delete and an insert in one transaction.
  async settle(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    item: MediaReceipt,
    state: "words" | "erased",
  ): Promise<void> {
    await withClientTransaction(this.client, { authorization }, () =>
      this.settleHere(authorization, scope, item, state),
    );
  }

  /** `settle`, in the caller's open transaction. */
  async settleHere(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    item: MediaReceipt,
    state: "words" | "erased",
  ): Promise<void> {
    const key = [scope.tenantId, scope.worldId, item.item];
    await this.lockItem(scope, item.item);
    await this.client.query(
      `DELETE FROM clockgrove.media_desk_items WHERE tenant_id=$1 AND world_id=$2 AND item_id=$3
         AND ($4 = 'erased' OR state = 'kept')`,
      [...key, state],
    );
    // `words` replaces a `kept` row and records an absent one; it never brings back an erased item.
    await this.client.query(
      `INSERT INTO clockgrove.media_desk_items
         (tenant_id,world_id,item_id,principal_id,kind,words,state,times) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT DO NOTHING`,
      [
        ...key,
        authorization.principalId,
        item.kind,
        state === "words" ? item.words : null,
        state,
        state === "words" && item.times ? JSON.stringify(item.times) : null,
      ],
    );
    if (state === "erased")
      await this.client.query(
        `DELETE FROM clockgrove.media_desk_items WHERE tenant_id=$1 AND world_id=$2
           AND state = 'erased' AND recorded_at < statement_timestamp() - make_interval(days => $3)`,
        [scope.tenantId, scope.worldId, ERASED_MARKER_DAYS],
      );
  }
}

/**
 * What a player is told before their first file: who will see what they bring, which services
 * check it and how to delete it. `version` is the SHA-256 of the rest, so a yes is to these words:
 * when they change, the player is asked again.
 */
export interface MediaNotice {
  readonly version: string;
  readonly seenBy: string;
  readonly checkedBy: readonly { readonly service: string; readonly does: string }[];
  readonly deleting: string;
}

/** Whether what the rules let a player bring keeps its file, so that the notice says finders open it. */
const keepsFiles = (view: BringingView | undefined) =>
  bringable(view, "photo") === "file" || bringable(view, "sound") === "file";

// The services the desk's composition (apps/media-desk/src/main.ts) sends a file or its words to.
const PHOTO_SERVICES = [
  {
    service: "Amazon Rekognition (AWS)",
    does: "looks for nudity, bank cards, identity documents, children and readable text in a photo",
  },
  { service: "Anthropic", does: "describes a photo in a few plain sentences" },
];
const SOUND_SERVICES = [{ service: "OpenAI", does: "writes down what is said in a recording" }];
const WORDS_SERVICE = {
  service: "Vercel AI Gateway, to the model the world's owner chooses",
  does: "reads the description or what was said for personal details and sexual content",
};

/** The notice for the kinds the world's rules let a player bring, as they stand now. */
export async function mediaNotice(
  view: BringingView | undefined,
  expires?: true,
  searchable = false,
): Promise<MediaNotice> {
  const photo = bringable(view, "photo");
  const sound = bringable(view, "sound");
  const files = keepsFiles(view);
  // Only a world has these acts: a private game, whose files go as it expires, has none of them.
  const [changed, torn] = expires
    ? ["", ""]
    : [
        " Leaving it where others can take it also says yes to this: whoever holds it can write on it, tear it up or answer it with one of theirs. While you hold it, nobody else can.",
        " Whoever holds it can tear it up: then its file and words are erased too and can't be brought back, and the world records who did it and when.",
      ];
  const words = {
    seenBy: !files
      ? `The media desk deletes your file once it is checked, and only its description stays. You can read it, and so can the world's owner, who runs the desk. Nobody else in this world can, unless you bring it into the world: then those in the room when it is shown or played, characters too, learn its words.${changed}`
      : `You, and the world's owner, who runs the media desk that checks your file and keeps it in their own storage. Nobody else can open it unless you bring it into the world: then whoever finds it can show or play it, and open the file while signed in to the world. Those in the room, characters too, learn its words.${changed}`,
    checkedBy: [
      ...(photo ? PHOTO_SERVICES : []),
      ...(sound ? SOUND_SERVICES : []),
      ...(photo || sound ? [WORDS_SERVICE] : []),
      ...(searchable
        ? [
            {
              service: "GroveIndex and the search model the owner chooses",
              does: "indexes the checked words of things you bring so visitors can find things they could see. Deleting also removes the indexed words and times on synchronization.",
            },
          ]
        : []),
    ],
    deleting: [
      ...(expires
        ? [
            "What you bring stays in this game: when the game expires, its files and words are erased.",
          ]
        : []),
      `Erase anything you brought whenever you like (media erase): the desk deletes the file and the world forgets its description. If you brought it into the world, it is taken out, and characters forget it. The world's owner can delete it too.${torn} Deleting can't undo copies in your own messages or saved by you or anyone who opened it, a line a character has already said about it, or your saved chat until it ends. A file that fails a check is deleted at once and nothing of it is kept. Taking back your yes stops new uploads, and others opening your files from then on; erase what you brought to remove that too.`,
    ].join(" "),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(words));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const version = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return { version, ...words };
}

/** The version of the notice a player says yes to now, if it says finders can open their files. */
export async function findersNotice(view: BringingView | undefined, expires?: true) {
  return keepsFiles(view) ? (await mediaNotice(view, expires)).version : undefined;
}

/** What the desk answered a player's upload: one of its refusal categories. */
const DESK_REFUSED = {
  ticket: "This file came without a valid request from the world, so nothing was kept.",
  "too-large": "This file is too large to send, so nothing was kept.",
  "unsupported-type":
    "This kind of file can't be sent here. Send a photo or a voice recording instead.",
  "not-accepted": "This photo can't be accepted, so it was deleted and nothing was kept.",
  "sexual-content":
    "This file shows or describes nudity or sexual content, so it was deleted and nothing was kept.",
  "bank-card": "This photo shows a bank card, so it was deleted and nothing was kept.",
  "id-document": "This photo shows an identity document, so it was deleted and nothing was kept.",
  "personal-text":
    "This photo shows readable personal details, so it was deleted and nothing was kept.",
  child:
    "This photo shows a child, which this world doesn't allow, so it was deleted and nothing was kept.",
  words: "This file's words included personal details, so it was deleted and nothing was kept.",
  "no-words":
    "We couldn't make out any words in this recording, so it can't be checked. It was deleted and nothing was kept.",
  edited:
    "This recording was edited in a way we can't clean, so save it as a new recording and send that. Nothing was kept.",
  violence:
    "This file shows or describes violence, which this world doesn't allow, so it was deleted and nothing was kept.",
  hate: "This file shows or says something hateful, which this world doesn't allow, so it was deleted and nothing was kept.",
  "bad-language":
    "This file's words include language this world doesn't allow, so it was deleted and nothing was kept.",
  budget: "This world has used up its budget for files, so nothing was kept.",
} as const;
/** The desk's categories for a file it didn't judge, each with its sentence, and the world's own. */
const NOT_CHECKED = {
  "check-failed": "This file couldn't be checked, so it was deleted and nothing was kept.",
  timeout: "Checking this file took too long, so it was deleted and nothing was kept.",
  busy: "Too many files are being checked right now. Please try again in a little while.",
  "photos-off": "Photos can't be accepted right now, so nothing was kept.",
  /** The desk never had all of it. */
  unreachable:
    "It couldn't be checked just now, so nothing was kept. Carry on playing, and try again later.",
  /** The desk had all of it, and its answer never came. */
  expired:
    "We never heard how its check went. Ask about it again, or delete it to be sure nothing is kept.",
} as const;
const NO_LONGER_ALLOWED =
  "This world no longer takes this kind of file, so it was deleted and nothing was kept.";
/** Why the world itself keeps nothing of an upload the desk may have passed. */
const NOT_KEPT = {
  "not-allowed": NO_LONGER_ALLOWED,
  erased: "You deleted this file, so nothing was kept.",
  "player-muted":
    "A moderator muted you before this file was kept, so it was deleted and nothing was kept.",
  "player-limit":
    "You've brought as many of these as this world lets one player bring, so it was deleted and nothing was kept.",
  "world-limit":
    "This world has taken as many of these as it can hold, so it was deleted and nothing was kept.",
} as const;
/** The one sentence for each outcome of an upload that didn't pass. */
const OUTCOME_REASONS: Readonly<Record<string, string>> = {
  ...DESK_REFUSED,
  ...NOT_CHECKED,
  ...NOT_KEPT,
};

export type MediaUploadState = "checking" | "passed" | "refused" | "unchecked";

/** An upload as its player follows it. */
export interface MediaUpload {
  readonly uploadId: string;
  readonly kind: MediaKind;
  readonly state: MediaUploadState;
  /** Refused or unchecked: what the desk answered, or the world's own outcome (`NOT_CHECKED`, `NOT_KEPT`). */
  readonly outcome?: string;
  /** Passed: the item the desk's receipt named. */
  readonly item?: string;
}

/** What the world records of an upload, before its expiry is read into it. */
export interface MediaUploadRow extends MediaUpload {
  /** Still `checking`, past its life: no answer came. */
  readonly expired: boolean;
}

export type MediaUploadAnswer =
  | { readonly state: "passed"; readonly kind: MediaKind; readonly item: string }
  | { readonly state: "refused" | "unchecked"; readonly outcome: string };

/**
 * The upload an answer leaves, or why it can't be taken: one is answered once. A receipt for
 * it may still pass one that ran out or couldn't be checked, since the desk did check it, and
 * the same receipt again answers the same.
 */
export function answerUpload(
  row: MediaUploadRow,
  answer: MediaUploadAnswer,
): MediaUpload | "used" | "mismatch" {
  const base = { uploadId: row.uploadId, kind: row.kind };
  if (answer.state === "passed") {
    if (answer.kind !== row.kind) return "mismatch";
    if (row.state === "passed") return row.item === answer.item ? view(row) : "used";
    if (row.state === "refused") return "used";
    return { ...base, state: "passed", item: answer.item };
  }
  if (row.state !== "checking") return "used";
  return { ...base, state: answer.state, outcome: answer.outcome };
}

/** A recorded upload as its player sees it: one that ran out unanswered couldn't be checked. */
function view(row: MediaUploadRow): MediaUpload {
  const { expired, ...upload } = row;
  return expired
    ? { uploadId: row.uploadId, kind: row.kind, state: "unchecked", outcome: "expired" }
    : upload;
}

/** An upload for the player's status: its state, and in plain words why when it didn't pass. */
export function followUpload(row: MediaUploadRow): Record<string, unknown> {
  const upload = view(row);
  const reason = upload.outcome === undefined ? undefined : OUTCOME_REASONS[upload.outcome];
  return { ...upload, ...(reason && { reason }) };
}

/** Why the world takes no file, in the order it asks. */
export type MediaSendRefusal = "player_muted" | "player_limit" | "world_limit";

// Decision: a status read is a short list. A player keeps their latest 20 finished uploads per
// world; those still being checked are never dropped, so the limits count them.
export const FINISHED_UPLOADS_KEPT = 20;

/** A player's yes and uploads in one world; each is theirs alone. */
export interface MediaUploads {
  /** The version of the notice the player said yes to, if they have. */
  agreed(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
  ): Promise<string | undefined>;
  /** `findersOpen`: the notice says whoever finds what they bring can open its file. */
  agree(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    notice: string,
    findersOpen: boolean,
  ): Promise<void>;
  withdraw(authorization: RuntimeAuthorizationContext, scope: RuntimeScope): Promise<void>;
  /**
   * Records an upload being checked, unless the player is muted or the player's or the world's
   * limit for the kind has no room; the count and the record are one step.
   */
  issue(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    upload: { readonly id: string; readonly kind: MediaKind; readonly lifetimeS: number },
    limits: { readonly perVisitor: number; readonly worldTotal: number },
  ): Promise<MediaSendRefusal | undefined>;
  /** The player's latest uploads, newest first. */
  list(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
  ): Promise<readonly MediaUploadRow[]>;
  find(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    id: string,
  ): Promise<MediaUploadRow | undefined>;
  /** Takes an answer for the player's upload, once (`answerUpload`); undefined, no such upload. */
  answer(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    id: string,
    answer: MediaUploadAnswer,
  ): Promise<MediaUploadRow | "used" | "mismatch" | undefined>;
}

const UPLOAD_COLUMNS = `ticket_id, kind, state, outcome, item_id,
  (state = 'checking' AND expires_at <= statement_timestamp()) AS expired`;

interface UploadRecord {
  ticket_id: string;
  kind: MediaKind;
  state: MediaUploadState;
  outcome: string | null;
  item_id: string | null;
  expired: boolean;
}

const uploadRow = (row: UploadRecord): MediaUploadRow => ({
  uploadId: row.ticket_id,
  kind: row.kind,
  state: row.state,
  ...(row.outcome !== null && { outcome: row.outcome }),
  ...(row.item_id !== null && { item: row.item_id }),
  expired: row.expired,
});

/** The yes and uploads in the world's PostgreSQL; the tables' policies show each player only their own. */
export class PostgreSqlMediaUploads implements MediaUploads {
  constructor(private readonly client: PostgreSqlClient) {}

  async agreed(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
  ): Promise<string | undefined> {
    const { rows } = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      () =>
        this.client.query(
          "SELECT notice FROM clockgrove.media_desk_consents WHERE tenant_id=$1 AND world_id=$2",
          [scope.tenantId, scope.worldId],
        ),
    );
    return (rows[0] as { notice: string } | undefined)?.notice;
  }

  async agree(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    notice: string,
    findersOpen: boolean,
  ): Promise<void> {
    await withClientTransaction(this.client, { authorization }, async () => {
      await this.client.query(
        "DELETE FROM clockgrove.media_desk_consents WHERE tenant_id=$1 AND world_id=$2",
        [scope.tenantId, scope.worldId],
      );
      await this.client.query(
        `INSERT INTO clockgrove.media_desk_consents (tenant_id,world_id,principal_id,notice,finders_open)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [scope.tenantId, scope.worldId, authorization.principalId, notice, findersOpen],
      );
    });
  }

  async withdraw(authorization: RuntimeAuthorizationContext, scope: RuntimeScope): Promise<void> {
    await withClientTransaction(this.client, { authorization }, () =>
      this.client.query(
        "DELETE FROM clockgrove.media_desk_consents WHERE tenant_id=$1 AND world_id=$2",
        [scope.tenantId, scope.worldId],
      ),
    );
  }

  async issue(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    upload: { readonly id: string; readonly kind: MediaKind; readonly lifetimeS: number },
    limits: { readonly perVisitor: number; readonly worldTotal: number },
  ): Promise<MediaSendRefusal | undefined> {
    const world = [scope.tenantId, scope.worldId];
    return withClientTransaction(this.client, { authorization }, async () => {
      // One upload or new item of a kind at a time per world.
      await lockKind(this.client, scope, upload.kind);
      const refusal = await noRoom(this.client, scope, upload.kind, limits);
      if (refusal !== undefined) return refusal;
      await this.client.query(
        `DELETE FROM clockgrove.media_desk_tickets WHERE tenant_id=$1 AND world_id=$2 AND ticket_id IN (
           SELECT ticket_id FROM clockgrove.media_desk_tickets WHERE tenant_id=$1 AND world_id=$2
             AND (state <> 'checking' OR expires_at <= statement_timestamp())
           ORDER BY issued_at DESC, ticket_id OFFSET $3)`,
        [...world, FINISHED_UPLOADS_KEPT],
      );
      await this.client.query(
        `INSERT INTO clockgrove.media_desk_tickets
           (tenant_id,world_id,ticket_id,principal_id,kind,state,issued_at,expires_at)
         VALUES ($1,$2,$3,$4,$5,'checking',statement_timestamp(),
           statement_timestamp() + make_interval(secs => $6))`,
        [...world, upload.id, authorization.principalId, upload.kind, upload.lifetimeS],
      );
      return undefined;
    });
  }

  async list(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
  ): Promise<readonly MediaUploadRow[]> {
    const { rows } = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      () =>
        this.client.query(
          `SELECT ${UPLOAD_COLUMNS} FROM clockgrove.media_desk_tickets
           WHERE tenant_id=$1 AND world_id=$2 ORDER BY issued_at DESC, ticket_id LIMIT $3`,
          [scope.tenantId, scope.worldId, FINISHED_UPLOADS_KEPT],
        ),
    );
    return (rows as UploadRecord[]).map(uploadRow);
  }

  async find(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    id: string,
  ): Promise<MediaUploadRow | undefined> {
    const { rows } = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      () =>
        this.client.query(
          `SELECT ${UPLOAD_COLUMNS} FROM clockgrove.media_desk_tickets
           WHERE tenant_id=$1 AND world_id=$2 AND ticket_id=$3`,
          [scope.tenantId, scope.worldId, id],
        ),
    );
    const row = rows[0] as UploadRecord | undefined;
    return row && uploadRow(row);
  }

  // The runtime role can't change a row, so an answer is a delete and an insert in one transaction.
  async answer(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    id: string,
    answer: MediaUploadAnswer,
  ): Promise<MediaUploadRow | "used" | "mismatch" | undefined> {
    const key = [scope.tenantId, scope.worldId, id];
    return withClientTransaction(this.client, { authorization }, async () => {
      // Answers to one upload run one after another, so only the first is taken.
      await this.client.query(
        "SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended('media_desk_ticket' || '/' || $1 || '/' || $2 || '/' || $3, 1929))",
        key,
      );
      const { rows } = await this.client.query(
        `SELECT ${UPLOAD_COLUMNS}, issued_at, expires_at FROM clockgrove.media_desk_tickets
         WHERE tenant_id=$1 AND world_id=$2 AND ticket_id=$3`,
        key,
      );
      const row = rows[0] as (UploadRecord & { issued_at: Date; expires_at: Date }) | undefined;
      if (row === undefined) return undefined;
      const next = answerUpload(uploadRow(row), answer);
      if (typeof next === "string") return next;
      await this.client.query(
        "DELETE FROM clockgrove.media_desk_tickets WHERE tenant_id=$1 AND world_id=$2 AND ticket_id=$3",
        key,
      );
      await this.client.query(
        `INSERT INTO clockgrove.media_desk_tickets
           (tenant_id,world_id,ticket_id,principal_id,kind,state,outcome,item_id,issued_at,expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          ...key,
          authorization.principalId,
          next.kind,
          next.state,
          next.outcome ?? null,
          next.item ?? null,
          row.issued_at,
          row.expires_at,
        ],
      );
      return { ...next, expired: false };
    });
  }
}

/** The desk's own Worker, bound to the world's by the deploy that runs both. */
export interface MediaDeskService {
  readonly fetch: typeof fetch;
}

/**
 * How the world reaches its desk: through the bound Worker when the deploy runs the desk, since a
 * Worker's fetch to a host in its own zone passes by that zone's Worker routes; else by its URL.
 */
export const mediaDeskFetch =
  (service: MediaDeskService | undefined): typeof fetch =>
  (input, init) =>
    service ? service.fetch(input, init) : fetch(input, init);

/** Where the desk is and how the world signs what it asks of it. */
export interface DeskAccess {
  readonly url: string;
  readonly signer: MediaDeskSigner;
  readonly fetch: typeof fetch;
}

/** The world's media desk: its signer, its store of items and the desk's erase route. */
export interface MediaDeskPort extends DeskAccess {
  searchable?(scope: RuntimeScope): boolean;
  /** `open` when the world's space is open to strangers, else `invited`. */
  mode(scope: RuntimeScope, context: TrustedExecutionContext): Promise<WorldMode>;
  /** The pack's bringing rules as the deployment's cap lowers them; undefined, none. */
  bringing(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
  ): Promise<BringingView | undefined>;
  items<T>(operation: (items: MediaItems) => Promise<T>): Promise<T>;
  uploads<T>(operation: (uploads: MediaUploads) => Promise<T>): Promise<T>;
  /** What became of items brought into the world; absent, erasing one touches the item alone. */
  readonly brought?: BroughtMedia;
  /** True in a private game, whose items go with it when it expires: the notice says so. */
  readonly expires?: true;
}

/** Brought photos and recordings, for whoever may delete them. */
export interface BroughtMedia {
  find(
    authorization: RuntimeAuthorizationContext,
    asked: MediaDeletionScope,
    key: string,
  ): Promise<DeletableMedia | undefined>;
  /**
   * Records that the caller may delete the item, before the desk is asked, so they complete the
   * deletion whatever they become meanwhile; false when they may not.
   */
  begin(
    authorization: RuntimeAuthorizationContext,
    asked: MediaDeletionScope,
    item: string,
  ): Promise<boolean>;
  /**
   * Forgets the item's words, characters' memories of it and every prompt that quoted it, and settles
   * the caller's `own` item as erased, in one transaction no bring of it can cut into. Answers with
   * the thing it became, also one brought only just now.
   */
  forget(
    authorization: RuntimeAuthorizationContext,
    asked: MediaDeletionScope,
    item: string,
    own: MediaReceipt | undefined,
  ): Promise<DeletableMedia | undefined>;
}

export type MediaRoute = "status" | "consent" | "send" | "collect" | "erase";
/**
 * `open` and `file` are the opening of what was played or brought; `open` also answers in a world
 * without a desk, for what its pack's author put there.
 */
export type MediaPath = MediaRoute | "open" | "file";
export const MEDIA_ROUTES: Readonly<Record<string, MediaPath>> = {
  "/v1/runtime/media/status": "status",
  "/v1/runtime/media/consent": "consent",
  "/v1/runtime/media/send": "send",
  "/v1/runtime/media/collect": "collect",
  "/v1/runtime/media/open": "open",
  "/v1/runtime/media/file": "file",
  "/v1/runtime/media/erase": "erase",
};

export interface MediaRequest {
  readonly scope: RuntimeScope;
  readonly kind?: MediaKind;
  readonly item?: string;
  /** Erase: the brought thing, by its id in the world, in place of its item. */
  readonly thing?: string;
  /** Collect: the upload the answer is for. Erase: the caller's upload, in place of its item. */
  readonly uploadId?: string;
  /** Consent: the version of the notice the player says yes to, or false to take the yes back. */
  readonly agree?: string | false;
  /** Open and file: the caller's own play, and what their app can present (`text` when it doesn't say). */
  readonly event?: string;
  readonly presents?: ClientPresents;
}

/**
 * What the world's bringing rules let a member keep of a kind: the file (`full`), only its words
 * (`words`), or nothing (no rules, `off`, or no rule for the kind).
 */
export function bringable(
  view: BringingView | undefined,
  kind: MediaKind,
): "file" | "words" | undefined {
  const rule = kind === "photo" ? view?.photograph : view?.recording;
  if (view === undefined || rule === undefined || view.level === "off") return;
  return view.level === "full" ? "file" : "words";
}

/** The author's filters as the world's request carries them to the desk; the pack alone sets them. */
export function mediaFilters(view: BringingView): MediaFilters {
  const { violence, hate, badLanguage } = view.filters;
  return { violence, hate, words: badLanguage === null ? null : [...badLanguage] };
}

const scopeKeys = ["version", "tenantId", "worldId", "timelineId", "spaceId"];
const routeKeys: Record<MediaPath, readonly string[]> = {
  status: [],
  consent: ["agree"],
  send: ["kind"],
  collect: ["uploadId"],
  open: ["event"],
  file: ["event"],
  erase: ["item"],
};

const uuid = (value: unknown, path: string, what: string): string => {
  const text = string(value, path);
  if (!ITEM_ID.test(text)) throw new ContractDecodeError(path, `expected a ${what}`);
  return text;
};

export function decodeMediaRequest(route: MediaPath, value: unknown): MediaRequest {
  const v = record(value, "media");
  // An erase names its item, the thing it became or the upload it was sent as.
  // A file is asked for by the caller's play, or by the item they brought.
  const fields =
    route === "erase" && ("thing" in v || "uploadId" in v)
      ? ["thing" in v ? "thing" : "uploadId"]
      : route === "file" && "item" in v
        ? ["item"]
        : routeKeys[route];
  const opens = route === "open" || route === "file";
  const optional = opens ? ["presents"] : [];
  exactKeys(v, [...scopeKeys, ...fields], optional, "media");
  literalVersion(v.version, 1, "media.version");
  const scope = decodeBrowserScope({
    tenantId: v.tenantId,
    worldId: v.worldId,
    timelineId: v.timelineId,
    spaceId: v.spaceId,
  }) as RuntimeScope;
  if (route === "status") return { scope };
  if (route === "send") return { scope, kind: literal(v.kind, ["photo", "sound"], "media.kind") };
  if (route === "consent") {
    if (v.agree === false) return { scope, agree: false };
    const notice = string(v.agree, "media.agree");
    if (!/^[0-9a-f]{64}$/u.test(notice))
      throw new ContractDecodeError("media.agree", "expected a notice version or false");
    return { scope, agree: notice };
  }
  if (opens)
    return {
      scope,
      ...(fields[0] === "item"
        ? { item: uuid(v.item, "media.item", "desk item id") }
        : { event: decodeOpaqueId(v.event, "EventId", "media.event") }),
      ...(v.presents !== undefined && {
        presents: literal(v.presents, CLIENT_PRESENTS, "media.presents"),
      }),
    };
  if (fields[0] === "uploadId")
    return { scope, uploadId: uuid(v.uploadId, "media.uploadId", "upload id") };
  if (fields[0] === "thing") return { scope, thing: decodeOpaqueId(v.thing, "ObjectId") };
  return { scope, item: uuid(v.item, "media.item", "desk item id") };
}

/** A send's request, from the address the file is posted to: its body is the file alone. */
export function sendFields(url: string): Record<string, unknown> {
  const { version, ...fields } = Object.fromEntries(new URL(url).searchParams);
  return { ...fields, version: version === "1" ? 1 : version };
}

/** A player's file as it arrives, and its length when the sender says it. */
export interface SentFile {
  readonly body: ReadableStream<Uint8Array> | null;
  readonly length: string | null;
}

export interface MediaAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
  /** An erased item's thing that still stands in this place: the caller's `visitor.withdraw` takes it out. */
  readonly withdraw?: string;
}

const refused = (status: number, error: string): MediaAnswer => ({ status, body: { error } });

/** Why the world took no file, each in plain words. */
const SEND_REFUSALS = {
  media_consent_needed:
    "Read what happens to what you bring, and say yes to it, before you send anything.",
  media_not_allowed: "This world doesn't take this kind of file.",
  media_player_muted: "You can't bring things into this world while a moderator has muted you.",
  media_player_limit: "You've brought as many of these as this world lets one player bring.",
  media_world_limit: "This world has taken as many of these as it can hold.",
} as const;
const notTaken = (error: keyof typeof SEND_REFUSALS): MediaAnswer => ({
  status: 403,
  body: { error, reason: SEND_REFUSALS[error] },
});

/**
 * Sends the desk an erase request for the item, waiting at most 30 s; true only once the desk
 * answers `200 { erased: true }`.
 */
export async function deskErase(
  port: DeskAccess,
  world: DeskWorld,
  sender: string,
  item: string,
): Promise<boolean> {
  const request = await port.signer.request(world, "erase", sender, item);
  try {
    const answer = await port.fetch(`${port.url}/erase`, {
      method: "POST",
      headers: { authorization: `Bearer ${request}` },
      signal: AbortSignal.timeout(ERASE_TIMEOUT_MS),
    });
    return answer.status === 200 && ((await answer.json()) as { erased?: unknown }).erased === true;
  } catch {
    return false;
  }
}

/** Only opaque ids from this runtime's storage page, never words or sender names. */
export async function deskInventory(port: DeskAccess) {
  try {
    const response = await port.fetch(port.url + "/items/missing", {
      method: "POST",
      headers: {
        authorization: "Bearer " + (await port.signer.inventory()),
        "content-type": "application/json",
      },
      body: JSON.stringify({ inventory: true }),
      signal: AbortSignal.timeout(ERASE_TIMEOUT_MS),
    });
    if (response.status === 200) {
      const { inventory } = (await response.json()) as { inventory: unknown };
      if (Array.isArray(inventory) && inventory.length <= COMPARED_AT_ONCE)
        return inventory.filter(
          (entry) =>
            typeof entry?.item === "string" &&
            ITEM_ID.test(entry.item) &&
            typeof entry.digest === "string" &&
            /^[0-9a-f]{64}$/u.test(entry.digest),
        );
    }
  } catch {
    /* An unavailable comparison must not prevent already queued erases. */
  }
  return [];
}

/**
 * Which of the world's `items` the desk no longer keeps. Undefined unless it answers for every one:
 * a desk that can't be reached, or can't read its store, says nothing about any item.
 */
export async function deskMissing(
  port: DeskAccess,
  world: MediaWorld,
  items: readonly string[],
): Promise<readonly string[] | undefined> {
  const missing: string[] = [];
  try {
    for (let at = 0; at < items.length; at += COMPARED_AT_ONCE) {
      const asked = items.slice(at, at + COMPARED_AT_ONCE);
      const answer = await port.fetch(`${port.url}/items/missing`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await port.signer.compare(world)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ items: asked }),
        signal: AbortSignal.timeout(ERASE_TIMEOUT_MS),
      });
      const said = answer.status === 200 ? ((await answer.json()) as { missing?: unknown }) : {};
      if (!Array.isArray(said.missing) || !said.missing.every((item) => asked.includes(item)))
        return undefined;
      missing.push(...(said.missing as string[]));
    }
  } catch {
    return undefined;
  }
  return missing;
}

/**
 * Each media kind gated by the installed pack, the caller's grant, what the caller's app presents
 * and the desk's budget, computed on every read; with the desk on and some kind allowed, the
 * world's signed pass for the desk to check before it makes anything.
 */
export async function readMediaSettings(
  desk: DeskAccess | "invalid" | undefined,
  scope: MediaWorld,
  sender: string,
  {
    allowed,
    granted,
  }: { allowed: readonly PresentationKind[]; granted: readonly PresentationKind[] | undefined },
  { presents = "text", forms }: MediaPresentation,
) {
  const before = mediaEntitlements(allowed, granted, { presents, budgetSpent: false });
  const open = MEDIA_KINDS.filter((kind) => before[kind].allowed);
  const result = { media: before, ...(forms?.length ? { forms } : {}) };
  if (open.length === 0 || desk === undefined || desk === "invalid") return result;
  if (await deskBudgetSpent(desk, scope, sender))
    return {
      ...result,
      media: mediaEntitlements(allowed, granted, { presents, budgetSpent: true }),
    };
  return { ...result, mediaPass: await desk.signer.pass(scope, sender, open) };
}

/**
 * Whether the desk says the owner's budget is spent, waiting at most 2 s. A desk that does not
 * answer `200 { spent: boolean }` in time is read as not spent: it checks again itself.
 */
async function deskBudgetSpent(
  port: DeskAccess,
  world: MediaWorld,
  sender: string,
): Promise<boolean> {
  const request = await port.signer.budget(world, sender);
  try {
    const answer = await port.fetch(`${port.url}/budget`, {
      method: "POST",
      headers: { authorization: `Bearer ${request}` },
      signal: AbortSignal.timeout(BUDGET_TIMEOUT_MS),
    });
    return answer.status === 200 && ((await answer.json()) as { spent?: unknown }).spent === true;
  } catch {
    return false;
  }
}

/** The whole body, or undefined once it passes `limit`; a body cut short of its length throws. */
export async function readCapped(
  response: Response,
  limit: number,
): Promise<Uint8Array | undefined> {
  const declared = response.headers.get("content-length");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body!.getReader();
  const tooLarge = async () => void (await reader.cancel().catch(() => undefined));
  if (Number(declared) > limit) return tooLarge() as Promise<undefined>;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) return tooLarge() as Promise<undefined>;
    chunks.push(value);
  }
  if (declared !== null && size !== Number(declared)) throw new Error("file cut short");
  return Buffer.concat(chunks, size);
}

// One budget-read interval for the whole answer, including both renders. A stalled
// transport must not hold the words even if it ignores cancellation.
const TURN_WAIT_MS = BUDGET_TIMEOUT_MS;
// Bound the desk envelope before decoding it, allowing the same space as an
// inline file after base64 encoding. The words must survive an oversized reply.
const MAX_ENCODED = (MAX_SHOWN_BYTES * 4) / 3;
type TurnKind = "picture" | "ambient_sound";
type TurnSettings = Awaited<ReturnType<typeof readMediaSettings>>;
const words = (text: string) => ({ type: "text" as const, text });
const missing = (kind: TurnKind, reason = "It isn't available just now.") =>
  words(`${kind === "picture" ? "Picture" : "Sound clip"} unavailable. ${reason}`);

async function makeTurnMedia(
  desk: DeskAccess,
  settings: TurnSettings,
  kind: TurnKind,
  answer: object,
  show: boolean,
) {
  const gate = settings.media[kind];
  if (!gate.allowed) return [missing(kind, MEDIA_REFUSAL_SENTENCES[gate.reason])];
  if (!("mediaPass" in settings)) return [missing(kind)];
  const picture = kind === "picture";
  const response = await desk.fetch(`${desk.url}/${picture ? "pictures" : "sounds"}`, {
    method: "POST",
    headers: { authorization: `Bearer ${settings.mediaPass}`, "content-type": "application/json" },
    body: JSON.stringify(picture && show ? { answer, format: "png" } : { answer }),
  });
  if (!response.ok)
    return [
      missing(kind, response.status === 402 ? MEDIA_REFUSAL_SENTENCES.budget_spent : undefined),
    ];
  const bytes = await readCapped(response, MAX_ENCODED);
  if (!bytes) return [missing(kind)];
  const body = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  const description = picture
    ? body.alt
    : Array.isArray(body.transcript)
      ? body.transcript.map((line) => (typeof line?.words === "string" ? line.words : "")).join(" ")
      : "";
  if (typeof description !== "string" || !description.trim()) return [missing(kind)];
  const text = words(`${picture ? "Picture description" : "Clip transcript"}: ${description}`);
  if (!show) return [text, missing(kind, MEDIA_REFUSAL_SENTENCES.client_cannot)];
  const mimeType = picture ? "image/png" : "audio/mpeg";
  const data = picture ? body.image : body.audio;
  if (body.type !== mimeType || typeof data !== "string" || !data || data.length > MAX_ENCODED)
    return [text, missing(kind)];
  return [text, { type: picture ? "image" : "audio", mimeType, data }];
}

export async function renderTurn(
  desk: DeskAccess | undefined,
  choices: { pictures: boolean; sound: boolean },
  answer: object,
  presents: unknown,
  settings: (desk: DeskAccess, presents: "pictures" | "sound" | "both") => Promise<TurnSettings>,
) {
  const kinds: TurnKind[] = [];
  if (choices.pictures) kinds.push("picture");
  if (choices.sound) kinds.push("ambient_sound");
  if (!desk) return kinds.map((kind) => missing(kind, "The media desk is off."));
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), TURN_WAIT_MS);
  const deadline = new Promise<null>((resolve) =>
    signal.addEventListener("abort", () => resolve(null)),
  );
  const bounded: DeskAccess = {
    ...desk,
    // Never followed: a redirect is no answer (`ok` is false). Workers know no `redirect: "error"`.
    fetch: (url, init) => desk.fetch(url, { ...init, signal, redirect: "manual" }),
  };
  try {
    // The adapter consumes the requested forms for their words. Only the app's
    // current declaration can authorize including bytes in its response.
    const read = settings(
      bounded,
      choices.pictures ? (choices.sound ? "both" : "pictures") : "sound",
    );
    const parts = await Promise.all(
      kinds.map(async (kind) => {
        const show =
          presents === "both" || presents === (kind === "picture" ? "pictures" : "sound");
        const result = read
          .then((value) =>
            signal.aborted ? null : makeTurnMedia(bounded, value, kind, answer, show),
          )
          .catch(() => null);
        return (await Promise.race([result, deadline])) ?? [missing(kind)];
      }),
    );
    return parts.flat();
  } finally {
    clearTimeout(timer);
  }
}

/** What the desk answered one file, and the id of the item its intake request gives. */
type DeskAnswer = { readonly item: string } & (
  | { readonly status: "waiting" }
  | { readonly status: "passed"; readonly receipt: string }
  | { readonly status: "refused"; readonly category: string }
);

function deskAnswer(body: Record<string, unknown>): DeskAnswer | undefined {
  const { item } = body;
  if (typeof item !== "string" || !ITEM_ID.test(item)) return;
  if (body.status === "waiting") return { item, status: "waiting" };
  if (body.status === "passed" && typeof body.receipt === "string")
    return { item, status: "passed", receipt: body.receipt };
  if (body.status === "refused" && typeof body.category === "string")
    return { item, status: "refused", category: body.category };
  return;
}

/**
 * Asks the desk, waiting at most 10 s, what it answered the sender's `upload`; undefined when it
 * can't be reached or answers outside its contract.
 */
export async function askDeskAnswer(
  port: DeskAccess,
  world: DeskWorld,
  sender: string,
  upload: string,
): Promise<DeskAnswer | undefined> {
  const request = await port.signer.answer(world, sender, upload);
  try {
    const answer = await port.fetch(`${port.url}/intake/answer`, {
      method: "POST",
      headers: { authorization: `Bearer ${request}` },
      signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    });
    if (answer.status === 200) return deskAnswer((await answer.json()) as Record<string, unknown>);
  } catch {
    // Unreachable, timed out or not JSON: no answer.
  }
  return undefined;
}

/** What became of a file passed to the desk, as far as the world saw. */
type Passed =
  /** The desk's own answer; a refusal a person may look at again carries its appeal token. */
  | { readonly answer: Verdict; readonly appealToken?: string }
  /** It grew past its kind's limit, and the rest was never read. */
  | "too-large"
  /** The desk never had all of it, or said something else: the sender or the desk went away. */
  | "not-taken"
  /** The desk has all of it and hasn't answered yet. */
  | "checking";
type Verdict =
  | { readonly status: "passed"; readonly receipt: string }
  | { readonly status: "refused"; readonly category: string };

/**
 * Passes a player's file to the desk as it arrives, on `request`, which the desk takes once. The
 * bytes are counted and let go: none is kept or logged here, and past `limit` no more is read.
 */
async function passToDesk(
  port: DeskAccess,
  request: string,
  { body, length }: { body: ReadableStream<Uint8Array>; length: string | null },
  limit: number,
): Promise<Passed> {
  let size = 0;
  let whole = false;
  const waiting = new AbortController();
  let timer = setTimeout(() => waiting.abort(), INTAKE_TIMEOUT_MS);
  const reader = body.getReader();
  const counted = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) {
            if (length !== null && Number(length) !== size)
              throw new Error("the file is shorter than its sender said");
            whole = true;
            clearTimeout(timer);
            timer = setTimeout(() => waiting.abort(), VERDICT_TIMEOUT_MS);
            return controller.close();
          }
          size += value.byteLength;
          if (size > limit) throw new Error("the file is over its kind's limit");
          controller.enqueue(value);
        } catch (error) {
          // The request is dropped, not ended: a file cut short must never look whole to the desk.
          waiting.abort();
          controller.error(error);
        }
      },
    },
    { highWaterMark: 0 },
  );
  try {
    const response = await port.fetch(`${port.url}/intake`, {
      method: "POST",
      headers: { authorization: `Bearer ${request}`, "content-type": "application/octet-stream" },
      body: counted,
      signal: waiting.signal,
      // Node's fetch asks for it with a body that streams.
      duplex: "half",
    } as RequestInit);
    const said = (await response.json()) as Record<string, unknown>;
    if (said.status === "passed" && typeof said.receipt === "string")
      return { answer: { status: "passed", receipt: said.receipt } };
    if (said.error === "media-refused" && typeof said.category === "string")
      return {
        answer: { status: "refused", category: said.category },
        ...(typeof said.appealToken === "string" && { appealToken: said.appealToken }),
      };
    if (size <= limit) return "not-taken";
  } catch {
    // Unreachable, cut off or not JSON: what the world saw of the file says which.
  } finally {
    clearTimeout(timer);
    // A desk that answered before the whole file came wants no more of it.
    if (!whole) {
      waiting.abort();
      await reader.cancel().catch(() => undefined);
    }
  }
  return size > limit ? "too-large" : whole ? "checking" : "not-taken";
}

/** An upload as collect answers it: with the item's words and what was kept once it passed. */
async function collected(
  port: MediaDeskPort,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  row: MediaUploadRow | undefined,
): Promise<MediaAnswer> {
  if (row === undefined) return refused(404, "media_upload_not_found");
  const upload = followUpload(row);
  const item =
    row.state === "passed"
      ? await port.items((store) => store.find(authorization, scope, row.item as string))
      : undefined;
  // An item erased since, or being erased, is no longer in the world: the upload alone says it passed.
  if (item === undefined || item.state === "erased" || item.closed)
    return { status: 200, body: { upload } };
  return {
    status: 200,
    body: { upload, words: item.words, kept: item.state === "kept" ? "file" : "words" },
  };
}

/**
 * Erases an item whole, the one way the world ever does: whoever may delete it is recorded, the desk
 * confirms its file and any answer kept with its words gone, and then the world forgets the words
 * with everything that came of them. Answers with the thing it became, if it was brought, or with
 * the refusal that left all as it was. `sender` is whom the desk knows the item by; absent, the desk
 * has nothing left of it.
 */
async function eraseItem(
  port: MediaDeskPort,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  item: string,
  own: MediaReceipt | undefined,
  sender: string | undefined,
): Promise<{ readonly refusal: MediaAnswer } | { readonly brought?: DeletableMedia }> {
  const asked = scope as MediaDeletionScope;
  if (port.brought !== undefined && !(await port.brought.begin(authorization, asked, item)))
    return { refusal: refused(404, "media_item_not_found") };
  // The world forgets the item only once the desk confirms, so it never forgets an item the desk
  // still keeps; the marker it leaves refuses the item's receipt from then on.
  if (sender !== undefined && !(await deskErase(port, scope, sender, item)))
    return { refusal: refused(502, "media_desk_unreachable") };
  if (port.brought === undefined) {
    if (own !== undefined)
      await port.items((store) => store.settle(authorization, scope, own, "erased"));
    return {};
  }
  // Looked up again as it is forgotten: a bring may have come in while the desk was asked.
  const brought = await port.brought.forget(authorization, asked, item, own);
  return brought === undefined ? {} : { brought };
}

/**
 * The item the caller's upload gave, for them to erase though the world never heard of it: the
 * desk's answer lasts a day, its file until it is erased. The desk works the item out from the
 * player and the upload, so an id that isn't theirs names nothing of anyone's. While the file may
 * still be in its check there is nothing to erase yet.
 */
async function uploadedItem(
  port: MediaDeskPort,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  sender: string,
  uploadId: string,
): Promise<
  | { readonly refusal: MediaAnswer }
  | { readonly item: string; readonly row: MediaUploadRow | undefined }
> {
  const row = await port.uploads((store) => store.find(authorization, scope, uploadId));
  if (row?.item !== undefined) return { item: row.item, row };
  const answer = await askDeskAnswer(port, scope, sender, uploadId);
  if (answer === undefined) return { refusal: refused(502, "media_desk_unreachable") };
  if (answer.status === "waiting" && row?.state === "checking" && !row.expired)
    return {
      refusal: {
        status: 409,
        body: {
          error: "media_still_checking",
          reason: "This file is still being checked. Delete it once its check is over.",
        },
      },
    };
  return { item: answer.item, row };
}

/**
 * Keeps what the desk passed as the caller's own, as the rules stand now, and marks their upload.
 * Answers with the refusal that left the upload as it was, or with the thing to take out of the
 * world, where the rules no longer take an item that had been brought.
 */
async function keepPassed(
  port: MediaDeskPort,
  uploadId: string,
  token: string,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  authorization: RuntimeAuthorizationContext,
): Promise<{ readonly refusal?: MediaAnswer; readonly withdraw?: string }> {
  const sender = context.principalId;
  const no = (status: number, error: string) => ({ refusal: refused(status, error) });
  let receipt: MediaReceipt;
  try {
    receipt = await port.signer.receipt(scope, token, sender);
  } catch (error) {
    if (error instanceof MediaReceiptRefusedError) return no(422, "media_receipt_refused");
    throw error;
  }
  const passed = { state: "passed", kind: receipt.kind, item: receipt.item } as const;
  const row = await port.uploads((store) => store.find(authorization, scope, uploadId));
  const next = row && answerUpload(row, passed);
  if (next === "mismatch") return no(422, "media_receipt_refused");
  // Answered meanwhile, by another request of the same player: it stands as it was answered.
  if (next === undefined || next === "used") return {};
  const mark = (answer: MediaUploadAnswer) =>
    port.uploads((store) => store.answer(authorization, scope, uploadId, answer));
  const existing = await port.items((store) => store.find(authorization, scope, receipt.item));
  if (existing?.state === "erased") return no(410, "media_item_erased");
  // The rules as they are now decide what stays, whatever the world already has: under `words`
  // the world keeps the words, with no rule for the kind nothing. The desk holds a file only for
  // a `file` receipt whose item the world hasn't reduced to its words; that file is erased, and
  // confirmed gone, before anything less than `file` is recorded, so no row the world writes here
  // ever names a file its rules don't let it keep. What the rules no longer take at all is erased
  // whole, with the thing it became if it was brought.
  const view = await port.bringing(scope, context);
  const keeps = bringable(view, receipt.kind);
  const rule = receipt.kind === "photo" ? view?.photograph : view?.recording;
  const dropped = async (outcome: string) => {
    const gone = await eraseItem(port, authorization, scope, receipt.item, receipt, sender);
    if ("refusal" in gone) return gone;
    await mark({ state: "refused", outcome });
    return gone.brought?.here ? { withdraw: gone.brought.thing } : {};
  };
  if (keeps === undefined || rule === undefined) return dropped("not-allowed");
  const fileAtDesk = receipt.keep === "file" && existing?.state !== "words";
  if (fileAtDesk && keeps !== "file" && !(await deskErase(port, scope, sender, receipt.item)))
    return no(502, "media_desk_unreachable");
  const wanted = fileAtDesk && keeps === "file" ? "kept" : "words";
  // A new item takes a place under the player's and the world's limits as an upload does, counted
  // with the insert, so one that ran out never lets a player keep more than the limits allow; its
  // own upload, still being checked, is the place it takes. The insert and the erased marker share
  // the item's key, so an erased item never comes back.
  const room = { limits: rule, upload: uploadId };
  const state = await port.items(async (store) => {
    const held = await store.keep(authorization, scope, receipt, wanted, room);
    if (wanted === "kept" || held !== "kept") return held;
    await store.settle(authorization, scope, receipt, "words");
    return store.keep(authorization, scope, receipt, wanted);
  });
  if (state === "erased") return no(410, "media_item_erased");
  // No room: the world keeps only the erased marker, so the receipt is spent.
  if (state !== "kept" && state !== "words") return dropped(state.replace("_", "-"));
  await mark(passed);
  return {};
}

/** Records the desk's verdict on the caller's upload, once it gave one, and answers how it stands. */
async function settleUpload(
  port: MediaDeskPort,
  uploadId: string,
  verdict: Verdict | undefined,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  authorization: RuntimeAuthorizationContext,
): Promise<MediaAnswer> {
  let withdraw: string | undefined;
  if (verdict?.status === "passed") {
    const kept = await keepPassed(port, uploadId, verdict.receipt, scope, context, authorization);
    if (kept.refusal !== undefined) return kept.refusal;
    withdraw = kept.withdraw;
  } else if (verdict?.status === "refused") {
    // In the desk's own word; a category the world doesn't know wasn't judged.
    const { category } = verdict;
    const judged = Object.hasOwn(DESK_REFUSED, category);
    const state = judged ? "refused" : "unchecked";
    const outcome = judged || Object.hasOwn(NOT_CHECKED, category) ? category : "check-failed";
    await port.uploads((store) => store.answer(authorization, scope, uploadId, { state, outcome }));
  }
  const row = await port.uploads((store) => store.find(authorization, scope, uploadId));
  const answer = await collected(port, authorization, scope, row);
  return withdraw === undefined ? answer : { ...answer, withdraw };
}

/**
 * One media route for an authorized member; the caller has checked the scope and the persona. `file`
 * is what a `send` brings: nothing of it is read before every check here has passed.
 */
export async function answerMedia(
  port: MediaDeskPort,
  route: MediaRoute,
  input: MediaRequest,
  context: TrustedExecutionContext,
  authorization: RuntimeAuthorizationContext,
  file?: SentFile,
): Promise<MediaAnswer> {
  const sender = context.principalId;
  const { scope } = input;
  if (route === "status" || route === "consent") {
    // The notice as the rules stand now; a yes to other words is no yes.
    const bringing = await port.bringing(scope, context);
    const notice = await mediaNotice(bringing, port.expires, port.searchable?.(scope));
    if (route === "consent") {
      if (input.agree === false)
        await port.uploads((store) => store.withdraw(authorization, scope));
      else if (input.agree !== notice.version)
        return { status: 409, body: { error: "media_notice_changed", notice } };
      else {
        const findersOpen = keepsFiles(bringing);
        await port.uploads((store) =>
          store.agree(authorization, scope, notice.version, findersOpen),
        );
      }
      return { status: 200, body: { agreed: input.agree !== false } };
    }
    const [agreed, uploads] = await port.uploads(
      async (store) =>
        [await store.agreed(authorization, scope), await store.list(authorization, scope)] as const,
    );
    return {
      status: 200,
      body: { notice, agreed: agreed === notice.version, uploads: uploads.map(followUpload) },
    };
  }
  if (route === "send") {
    const kind = input.kind as MediaKind;
    const view = await port.bringing(scope, context);
    // Nothing is taken before the player said yes to the notice as it stands now.
    const notice = await mediaNotice(view, port.expires, port.searchable?.(scope));
    const agreed = await port.uploads((store) => store.agreed(authorization, scope));
    if (agreed !== notice.version) return notTaken("media_consent_needed");
    // Only a kind the world's bringing rules let members bring is taken, and the world's request
    // carries what the rules let the desk keep of it.
    const keep = bringable(view, kind);
    const rule = kind === "photo" ? view?.photograph : view?.recording;
    if (view === undefined || keep === undefined || rule === undefined)
      return notTaken("media_not_allowed");
    if (!file?.body) return refused(400, "media_file_missing");
    const limit = MAX_SENT_BYTES[kind];
    const tooLarge = { error: "media_too_large", reason: DESK_REFUSED["too-large"] };
    if (Number(file.length) > limit) return { status: 413, body: tooLarge };
    const uploadId = crypto.randomUUID();
    const refusal = await port.uploads((store) =>
      store.issue(authorization, scope, { id: uploadId, kind, lifetimeS: UPLOAD_LIFETIME_S }, rule),
    );
    if (refusal !== undefined) return notTaken(`media_${refusal}`);
    const mode = await port.mode(scope, context);
    const filters = mediaFilters(view);
    const request = await port.signer.intake(scope, sender, kind, mode, keep, filters, uploadId);
    const passed = await passToDesk(port, request, { body: file.body, length: file.length }, limit);
    const verdict: Verdict | undefined =
      passed === "checking"
        ? undefined
        : typeof passed === "string"
          ? { status: "refused", category: passed === "too-large" ? passed : "unreachable" }
          : passed.answer;
    const answer = await settleUpload(port, uploadId, verdict, scope, context, authorization);
    if (passed === "too-large") return { status: 413, body: { ...tooLarge, ...answer.body } };
    return typeof passed === "string" || passed.appealToken === undefined
      ? answer
      : { ...answer, body: { ...answer.body, appealToken: passed.appealToken } };
  }
  if (route === "collect") {
    const uploadId = input.uploadId as string;
    const row = await port.uploads((store) => store.find(authorization, scope, uploadId));
    // Only the caller's own upload: another player's reads as none.
    if (row === undefined) return refused(404, "media_upload_not_found");
    let verdict: Verdict | undefined;
    // The desk is asked only while its answer can still change the upload: one being checked, or
    // one that ran out or couldn't be checked, since a receipt still passes those.
    if (row.state === "checking" || row.state === "unchecked") {
      const answer = await askDeskAnswer(port, scope, sender, uploadId);
      if (answer === undefined) return refused(502, "media_desk_unreachable");
      if (answer.status !== "waiting") verdict = answer;
    }
    return settleUpload(port, uploadId, verdict, scope, context, authorization);
  }
  const asked = scope as MediaDeletionScope;
  let item = input.item;
  if (input.uploadId !== undefined) {
    const sent = await uploadedItem(port, authorization, scope, sender, input.uploadId);
    if ("refusal" in sent) return sent.refusal;
    item = sent.item;
    const kept = await port.items((store) => store.find(authorization, scope, item as string));
    if (kept === undefined) {
      const row = sent.row;
      // Marked erased in the world too, so no receipt for it is ever taken.
      const own = row && ({ item, kind: row.kind, keep: "file", words: "" } as const);
      const gone = await eraseItem(port, authorization, scope, item, own, sender);
      if ("refusal" in gone) return gone.refusal;
      if (row !== undefined)
        await port.uploads((store) =>
          store.answer(authorization, scope, row.uploadId, { state: "refused", outcome: "erased" }),
        );
      return erasedItem(gone.brought);
    }
  }
  let target: MediaReceipt | undefined;
  const brought = await port.brought?.find(authorization, asked, (item ?? input.thing) as string);
  const named = item ?? brought?.item;
  const found =
    named === undefined
      ? undefined
      : await port.items((store) => store.find(authorization, scope, named));
  if (found !== undefined && found.state !== "erased") target = found;
  else if (brought === undefined || !(brought.held || brought.here || brought.elsewhere))
    return refused(404, "media_item_not_found");
  // The desk knows the item as its sender's, whoever deletes it. One already erased, whose thing is
  // still there because its withdrawal was lost, has nothing left at the desk.
  const erasing = target?.item ?? brought!.item;
  const heldAs = target ? sender : brought!.held ? brought!.sender : undefined;
  const gone = await eraseItem(port, authorization, scope, erasing, target, heldAs);
  if ("refusal" in gone) return gone.refusal;
  return erasedItem(gone.brought);
}

/** The answer to an erase that is done, with the thing to take out of the world if it was brought. */
function erasedItem(brought: DeletableMedia | undefined): MediaAnswer {
  if (brought === undefined) return { status: 200, body: { erased: true } };
  const { here, elsewhere, thing } = brought;
  return {
    status: 200,
    body: { erased: true, thing: elsewhere ? "elsewhere" : "withdrawn" },
    ...(here && { withdraw: thing }),
  };
}

// What a player who just viewed or played a photo or recording may open of it (issue 1931): the
// file the media desk keeps, for one that was brought, or the asset the pack's author put there.
// All its words come with the answer, read from the play itself, so whenever the file can't be
// shown, it says why in plain words and nothing is lost. The file itself is only ever the answer to
// a request with the player's own credential, checked again each time: no address opens it.

/** How long after a play its player may open the file. Decision: long enough to look, and look again. */
export const OPEN_WITHIN_S = 300;
// Decision: the player waits at most 10 s for the desk to begin the file, then has the words alone.
const FILE_TIMEOUT_MS = 10_000;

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
  /** Whether the pack carries the asset's file, which the world's deploy gives its desk. */
  readonly carried?: boolean | undefined;
}

/** Whether the pack carries the file of its author's asset `assetId`. */
export const carriesAsset = (
  entities: readonly {
    readonly media?: { readonly assetId?: string; readonly file?: string };
  }[],
  assetId: string | undefined,
): boolean =>
  assetId !== undefined &&
  entities.some(({ media }) => media?.assetId === assetId && media.file !== undefined);

export type MediaOpening = {
  readonly kind: (typeof MEDIUM_KINDS)[keyof typeof MEDIUM_KINDS];
  readonly words: string;
} & (
  | { /** `media/file` gives the file to the same request. */ readonly file: true }
  | { readonly assetId: string /** As above. */; readonly file?: true }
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
/** The desk or the world gave no file this time. */
export const NO_FILE = "The file can't be opened just now, so it comes to you in words.";

/** What the player may open of `media` under `entitlements`, or why they have only its words. */
export function mediaOpening(
  media: Openable,
  entitlements: MediaEntitlements,
  desk: DeskAccess | undefined,
): MediaOpening {
  const { mediaId, assetId, carried, words, late } = media;
  const kind = MEDIUM_KINDS[media.kind];
  const allowed = entitlements[kind];
  const only = (reason: string) => ({ kind, words, reason });
  if (!allowed.allowed) return only(MEDIA_REFUSAL_SENTENCES[allowed.reason]);
  if (mediaId === undefined && assetId === undefined) return only(WORDS_ONLY);
  if (late) return only(TOO_LATE);
  if (mediaId === undefined)
    return { kind, words, assetId: assetId!, ...(carried && desk && { file: true as const }) };
  return desk ? { kind, words, file: true } : only(NO_FILE);
}

/** The caller's own kept item, to open as what they brought; undefined for any other. */
export async function ownMedia(
  port: Pick<MediaDeskPort, "items">,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  item: string,
): Promise<Openable | undefined> {
  const own = await port.items((store) => store.find(authorization, scope, item));
  if (own?.state !== "kept" || own.closed) return undefined;
  const kind = own.kind === "photo" ? "photograph" : "recording";
  return { kind, words: own.words, late: false, mediaId: item };
}

/**
 * The file of what `media` lets `sender` open, straight from the desk: asked for that one item and
 * player, passed through as it arrives and neither kept nor logged here. The desk's address never
 * leaves the world. Anything else is a refusal in words.
 */
export async function mediaFile(
  media: Openable,
  entitlements: MediaEntitlements,
  desk: DeskAccess,
  world: MediaWorld,
  sender: string,
): Promise<Response> {
  const refuse = (status: number, error: string, reason: string) =>
    Response.json({ error, reason }, { status, headers: { "cache-control": "no-store" } });
  const opening = mediaOpening(media, entitlements, desk);
  if (!("file" in opening))
    return refuse(403, "media_file_refused", "reason" in opening ? opening.reason : WORDS_ONLY);
  const authored = media.mediaId === undefined;
  const route = authored ? "asset" : "file";
  const id = authored ? media.assetId! : media.mediaId!;
  const request = await desk.signer.request(world, route, sender, id);
  // Only the wait for the desk to begin is limited here: the rest goes as fast as the player reads.
  const waiting = new AbortController();
  const timer = setTimeout(() => waiting.abort(), FILE_TIMEOUT_MS);
  const answer = await desk
    .fetch(`${desk.url}/${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${request}` },
      signal: waiting.signal,
    })
    .catch(() => undefined)
    .finally(() => clearTimeout(timer));
  if (answer?.status === 200 && answer.body) {
    const length = answer.headers.get("content-length");
    const brought = media.kind === "photograph" ? "image/jpeg" : "audio/mp4";
    // The author's file is of the type the pack's build read from it.
    const type = (authored && answer.headers.get("content-type")) || brought;
    return new Response(answer.body, {
      headers: {
        "content-type": type,
        ...(length !== null && { "content-length": length }),
        "cache-control": "private, no-store",
        "content-disposition": "attachment",
        "x-content-type-options": "nosniff",
      },
    });
  }
  await answer?.body?.cancel().catch(() => undefined);
  // The desk no longer has it: deleted there, whether or not the world has heard. The author's own
  // is never deleted, so its words stand.
  if (answer?.status === 404 && !authored) return refuse(404, NOT_OPENED.error, NOT_OPENED.reason);
  return refuse(502, "media_desk_unreachable", NO_FILE);
}
