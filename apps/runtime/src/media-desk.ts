// The world's side of the optional media desk (issue 1926; docs/protocols/media-desk.md). The world
// signs upload tickets, file requests and erase requests with its Ed25519 key, accepts only a
// receipt the desk signed for this world and this sender, and keeps the item's id, kind and words.
// It passes a file through to a player who may open it and never keeps one. Before a player's first ticket it shows them
// what happens to the file and takes their yes, and it records each ticket so the player alone can
// follow it (issue 1929).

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
  MEDIA_REFUSAL_SENTENCES,
  type MediaEntitlements,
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
import { decodeJwt, importJWK, type JWK, jwtVerify, SignJWT } from "jose";
import { now as wallClock } from "./clock.js";
import type { RuntimeScope } from "./types.js";

const DESK = "clockgrove-media-desk";
const ALG = "EdDSA";
export const UPLOAD_LIFETIME_S = 600;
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
// Decision: a player asking whether their page upload is ready waits at most 10 s for the desk's
// answer, one store read there; a desk that takes longer reads as unreachable, and they ask again.
const PAGE_ANSWER_TIMEOUT_MS = 10_000;
// Decision: a Settings read waits on the optional desk no longer than this; the desk checks its
// budget again before it makes anything, so a read that could not ask lets nothing past it.
const BUDGET_TIMEOUT_MS = 2_000;

export type MediaKind = "photo" | "sound";
export type WorldMode = "invited" | "open";
/** What the desk may keep of an item, from the world's bringing rules: its file, or only words. */
export type MediaKeep = "file" | "words";
/** The author's optional filters, signed into each ticket: `words` null when bad language is off. */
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

export interface MediaReceipt {
  readonly item: string;
  readonly kind: MediaKind;
  /** `words`: the desk kept no file and confirmed every copy erased. */
  readonly keep: MediaKeep;
  readonly words: string;
}

export class MediaReceiptRefusedError extends Error {}

/** The world a token is signed for or checked against. */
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
  /** An upload ticket whose `jti` is `id`, the ticket id the world records. */
  ticket(
    world: MediaWorld,
    sender: string,
    kind: MediaKind,
    mode: WorldMode,
    keep: MediaKeep,
    filters: MediaFilters,
    id: string,
  ): Promise<string>;
  request(
    world: MediaWorld,
    purpose: "file" | "erase" | "asset",
    sender: string,
    item: string,
  ): Promise<string>;
  /** The kinds a Settings read allowed the sender, for the desk to check before it makes any. */
  pass(world: MediaWorld, sender: string, media: readonly string[]): Promise<string>;
  /** Asks the desk whether the owner's budget is spent. */
  budget(world: MediaWorld, sender: string): Promise<string>;
  /** Asks the desk what it answered the sender's upload through the page on ticket `ticket`. */
  answer(world: MediaWorld, sender: string, ticket: string): Promise<string>;
  /** Asks the desk which of the world's items it no longer keeps. */
  compare(world: MediaWorld): Promise<string>;
  /** The desk's signed message that an item is gone; undefined for anything else. */
  gone(token: string): Promise<MediaGoneMessage | undefined>;
  /**
   * The desk's receipt for this world and sender. `anyAge` accepts one past its `exp`, for an
   * erase only: the receipt still proves whose item it is.
   */
  receipt(
    world: MediaWorld,
    token: string,
    sender: string,
    options?: { readonly anyAge?: boolean },
  ): Promise<MediaReceipt>;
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
    world: MediaWorld,
    typ: string,
    claims: Record<string, unknown>,
    sender: string,
    lifetimeS: number,
    jti: string = crypto.randomUUID(),
  ) => {
    const iat = Math.floor(now() / 1000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: ALG, typ })
      .setIssuer(await worldIssuer(origin, world))
      .setAudience(DESK)
      .setSubject(sender)
      .setIssuedAt(iat)
      .setExpirationTime(iat + lifetimeS)
      .setJti(jti)
      .sign(await worldKey);
  };
  return {
    ticket: (world, sender, kind, mode, keep, filters, id) =>
      sign(
        world,
        "media-ticket+jwt",
        { kind, mode, keep, filters: { ...filters } },
        sender,
        UPLOAD_LIFETIME_S,
        id,
      ),
    request: (world, purpose, sender, item) =>
      sign(world, `media-${purpose}+jwt`, { item }, sender, REQUEST_LIFETIME_S),
    // A pass lives as long as an upload ticket: a client reads its settings again within it.
    pass: (world, sender, media) =>
      sign(world, "media-pass+jwt", { media: media.join(" ") }, sender, UPLOAD_LIFETIME_S),
    budget: (world, sender) => sign(world, "media-budget+jwt", {}, sender, REQUEST_LIFETIME_S),
    answer: (world, sender, ticket) =>
      sign(world, "media-answer+jwt", { ticket }, sender, REQUEST_LIFETIME_S),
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
    async receipt(world, token, sender, options = {}) {
      if (token.length > MAX_RECEIPT_LENGTH) throw new MediaReceiptRefusedError("too long");
      let payload: Record<string, unknown>;
      try {
        // Any age: checked as at its own issue, so only `exp` is set aside.
        const at = options.anyAge ? Number(decodeJwt(token).iat) * 1000 : now();
        ({ payload } = await jwtVerify(token, await deskKey, {
          algorithms: [ALG],
          typ: "media-receipt+jwt",
          issuer: DESK,
          audience: await worldIssuer(origin, world),
          subject: sender,
          requiredClaims: ["iat", "exp"],
          currentDate: new Date(at),
        }));
      } catch {
        throw new MediaReceiptRefusedError("not the desk's receipt for this sender");
      }
      const { item, kind, keep, words } = payload;
      const names = Object.keys(payload).sort().join();
      if (
        names !== "aud,exp,iat,iss,item,keep,kind,sub,words" ||
        typeof item !== "string" ||
        !ITEM_ID.test(item) ||
        (kind !== "photo" && kind !== "sound") ||
        (keep !== "file" && keep !== "words") ||
        typeof words !== "string" ||
        words.length === 0 ||
        words.length > MAX_WORDS
      )
        throw new MediaReceiptRefusedError("unexpected claims");
      return { item, kind, keep, words };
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
}

// A receipt lives 7 days from before its item's erase; the marker outlives it, with a day to spare.
const ERASED_MARKER_DAYS = 8;

/** What the world keeps of a sender's items: id, kind and words, never the file. */
export interface MediaItems {
  /**
   * Keeps a receipt's item in `state` unless the world has it already, and answers the state it
   * has. With `room`, an item the world doesn't have yet is kept only if the caller may still
   * bring one of its kind, counted as for a ticket with `room.ticket`'s place free for it, and the
   * count and the record are one step; otherwise nothing is recorded and the answer says why.
   */
  keep(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    receipt: MediaReceipt,
    state: "kept" | "words",
    room?: { readonly limits: MediaLimits; readonly ticket?: string },
  ): Promise<MediaItemState | MediaTicketRefusal>;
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
 * One lock per world and kind, held to the end of the transaction: a new ticket and a new item of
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
 * the world's limit full. `ticket`, a ticket of the caller's still being checked, is the place the
 * new one takes, so it isn't counted against it.
 */
async function noRoom(
  client: PostgreSqlClient,
  scope: RuntimeScope,
  kind: MediaKind,
  limits: MediaLimits,
  ticket?: string,
): Promise<MediaTicketRefusal | undefined> {
  const world = [scope.tenantId, scope.worldId, kind];
  const { rows } = await client.query("SELECT clockgrove.media_desk_room($1,$2,$3) AS room", world);
  const room = (rows[0] as { room: { muted: boolean; mine: number; world: number } | null }).room;
  if (room === null) throw new Error("media desk room unavailable");
  if (room.muted) return "player_muted";
  const own =
    ticket === undefined
      ? 0
      : (
          await client.query(
            `SELECT 1 AS own FROM clockgrove.media_desk_tickets WHERE tenant_id=$1 AND world_id=$2
               AND kind=$3 AND ticket_id=$4 AND state='checking' AND expires_at > statement_timestamp()`,
            [...world, ticket],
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
    room?: { readonly limits: MediaLimits; readonly ticket?: string },
  ): Promise<MediaItemState | MediaTicketRefusal> {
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
            ? await noRoom(this.client, scope, receipt.kind, room.limits, room.ticket)
            : undefined;
        if (refusal !== undefined) return refusal;
      }
      await this.client.query(
        `INSERT INTO clockgrove.media_desk_items
           (tenant_id,world_id,item_id,principal_id,kind,words,state)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [
          scope.tenantId,
          scope.worldId,
          receipt.item,
          authorization.principalId,
          receipt.kind,
          receipt.words,
          state,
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
          "SELECT kind, words, state FROM clockgrove.media_desk_items WHERE tenant_id=$1 AND world_id=$2 AND item_id=$3",
          [scope.tenantId, scope.worldId, item],
        ),
    );
    const row = rows[0] as
      | { kind: MediaKind; words: string | null; state: MediaItemState }
      | undefined;
    // Only a `kept` item has a file at the desk.
    return (
      row && {
        item,
        kind: row.kind,
        keep: row.state === "kept" ? "file" : "words",
        words: row.words ?? "",
        state: row.state,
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
         (tenant_id,world_id,item_id,principal_id,kind,words,state) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT DO NOTHING`,
      [...key, authorization.principalId, item.kind, state === "words" ? item.words : null, state],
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
 * What a player is told before their first ticket: who will see what they bring, which services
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
): Promise<MediaNotice> {
  const photo = bringable(view, "photo");
  const sound = bringable(view, "sound");
  const files = keepsFiles(view);
  const words = {
    seenBy: !files
      ? "The media desk deletes your file once it is checked, and only its description stays. You can read it, and so can the world's owner, who runs the desk. Nobody else in this world can, unless you bring it into the world: then those in the room when it is shown or played, characters too, learn its words."
      : "You, and the world's owner, who runs the media desk that checks your file and keeps it in their own storage. Nobody else can open it unless you bring it into the world: then whoever finds it can show or play it, and open the file while signed in to the world. Those in the room, characters too, learn its words.",
    checkedBy: [
      ...(photo ? PHOTO_SERVICES : []),
      ...(sound ? SOUND_SERVICES : []),
      ...(photo || sound ? [WORDS_SERVICE] : []),
    ],
    deleting: [
      ...(expires
        ? [
            "What you bring stays in this game: when the game expires, its files and words are erased.",
          ]
        : []),
      "Erase anything you brought whenever you like (media erase): the desk deletes the file and the world forgets its description. If you brought it into the world, it is taken out, and characters forget it. The world's owner can delete it too. Deleting can't undo copies in your own messages or saved by you or anyone who opened it, a line a character has already said about it, or your saved chat until it ends. A file that fails a check is deleted at once and nothing of it is kept. Taking back your yes stops new uploads, and others opening your files from then on; erase what you brought to remove that too.",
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
  ticket: "This upload had no valid ticket from the world, so nothing was kept.",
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
/** The desk answers that mean a check, or the desk, is down, and `unreachable`: nothing was judged. */
const NOT_CHECKED = ["unreachable", "check-failed", "timeout", "busy", "photos-off"] as const;
export const MEDIA_OUTCOMES = [
  ...(Object.keys(DESK_REFUSED) as (keyof typeof DESK_REFUSED)[]),
  ...NOT_CHECKED,
] as const;
export type MediaOutcome = (typeof MEDIA_OUTCOMES)[number];

/** The sentence a player hears for a ticket that couldn't be checked, whatever the cause. */
export const NOT_CHECKED_REASON =
  "It couldn't be checked just now, so nothing was kept. Carry on playing, and try again later.";
const NO_LONGER_ALLOWED =
  "This world no longer takes this kind of file, so it was deleted and nothing was kept.";
/** A ticket refused when its receipt came, because the player or the world had no room left. */
const NO_ROOM: Readonly<Record<string, string>> = {
  "player-muted":
    "A moderator muted you before this file was kept, so it was deleted and nothing was kept.",
  "player-limit":
    "You've brought as many of these as this world lets one player bring, so it was deleted and nothing was kept.",
  "world-limit":
    "This world has taken as many of these as it can hold, so it was deleted and nothing was kept.",
};

export type MediaTicketState = "checking" | "passed" | "refused" | "unchecked";

/** A ticket as its player follows it. */
export interface MediaTicket {
  readonly ticketId: string;
  readonly kind: MediaKind;
  readonly state: MediaTicketState;
  /** Refused or unchecked: what the desk answered, `unreachable`, `expired` or `not-allowed`. */
  readonly outcome?: string;
  /** Passed: the item the desk's receipt named. */
  readonly item?: string;
}

/** What the world records of a ticket, before its expiry is read into it. */
export interface MediaTicketRow extends MediaTicket {
  /** Still `checking`, past its life: no answer came. */
  readonly expired: boolean;
}

export type MediaTicketAnswer =
  | { readonly state: "passed"; readonly kind: MediaKind; readonly item: string }
  | { readonly state: "refused" | "unchecked"; readonly outcome: string };

/**
 * The ticket an answer leaves, or why it can't be taken: a ticket is answered once. A receipt for
 * it may still pass a ticket that ran out or couldn't be checked, since the desk did check it, and
 * the same receipt again answers the same.
 */
export function answerTicket(
  row: MediaTicketRow,
  answer: MediaTicketAnswer,
): MediaTicket | "used" | "mismatch" {
  const base = { ticketId: row.ticketId, kind: row.kind };
  if (answer.state === "passed") {
    if (answer.kind !== row.kind) return "mismatch";
    if (row.state === "passed") return row.item === answer.item ? view(row) : "used";
    if (row.state === "refused") return "used";
    return { ...base, state: "passed", item: answer.item };
  }
  if (row.state !== "checking") return "used";
  return { ...base, state: answer.state, outcome: answer.outcome };
}

/** A recorded ticket as its player sees it: one that ran out unanswered couldn't be checked. */
function view(row: MediaTicketRow): MediaTicket {
  const { expired, ...ticket } = row;
  return expired
    ? { ticketId: row.ticketId, kind: row.kind, state: "unchecked", outcome: "expired" }
    : ticket;
}

/** A ticket for the player's status: its state, and in plain words why when it didn't pass. */
export function followTicket(row: MediaTicketRow): Record<string, unknown> {
  const ticket = view(row);
  const reason =
    ticket.state === "unchecked"
      ? NOT_CHECKED_REASON
      : ticket.state === "refused"
        ? ticket.outcome === "not-allowed"
          ? NO_LONGER_ALLOWED
          : (NO_ROOM[ticket.outcome ?? ""] ??
            DESK_REFUSED[ticket.outcome as keyof typeof DESK_REFUSED])
        : undefined;
  return { ...ticket, ...(reason && { reason }) };
}

/** Why the world gives no ticket, in the order it asks. */
export type MediaTicketRefusal = "player_muted" | "player_limit" | "world_limit";

// Decision: a status read is a short list. A player keeps their latest 20 finished tickets per
// world; tickets still being checked are never dropped, so the limits count them.
export const FINISHED_TICKETS_KEPT = 20;

/** A player's yes and tickets in one world; each is theirs alone. */
export interface MediaTickets {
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
   * Records a ticket being checked, unless the player is muted or the player's or the world's
   * limit for the kind has no room; the count and the record are one step.
   */
  issue(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    ticket: { readonly id: string; readonly kind: MediaKind; readonly lifetimeS: number },
    limits: { readonly perVisitor: number; readonly worldTotal: number },
  ): Promise<MediaTicketRefusal | undefined>;
  /** The player's latest tickets, newest first. */
  list(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
  ): Promise<readonly MediaTicketRow[]>;
  find(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    id: string,
  ): Promise<MediaTicketRow | undefined>;
  /** Takes an answer for the player's ticket, once (`answerTicket`); undefined, no such ticket. */
  answer(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    id: string,
    answer: MediaTicketAnswer,
  ): Promise<MediaTicketRow | "used" | "mismatch" | undefined>;
}

const TICKET_COLUMNS = `ticket_id, kind, state, outcome, item_id,
  (state = 'checking' AND expires_at <= statement_timestamp()) AS expired`;

interface TicketRecord {
  ticket_id: string;
  kind: MediaKind;
  state: MediaTicketState;
  outcome: string | null;
  item_id: string | null;
  expired: boolean;
}

const ticketRow = (row: TicketRecord): MediaTicketRow => ({
  ticketId: row.ticket_id,
  kind: row.kind,
  state: row.state,
  ...(row.outcome !== null && { outcome: row.outcome }),
  ...(row.item_id !== null && { item: row.item_id }),
  expired: row.expired,
});

/** The yes and tickets in the world's PostgreSQL; the tables' policies show each player only their own. */
export class PostgreSqlMediaTickets implements MediaTickets {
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
    ticket: { readonly id: string; readonly kind: MediaKind; readonly lifetimeS: number },
    limits: { readonly perVisitor: number; readonly worldTotal: number },
  ): Promise<MediaTicketRefusal | undefined> {
    const world = [scope.tenantId, scope.worldId];
    return withClientTransaction(this.client, { authorization }, async () => {
      // One ticket or new item of a kind at a time per world.
      await lockKind(this.client, scope, ticket.kind);
      const refusal = await noRoom(this.client, scope, ticket.kind, limits);
      if (refusal !== undefined) return refusal;
      await this.client.query(
        `DELETE FROM clockgrove.media_desk_tickets WHERE tenant_id=$1 AND world_id=$2 AND ticket_id IN (
           SELECT ticket_id FROM clockgrove.media_desk_tickets WHERE tenant_id=$1 AND world_id=$2
             AND (state <> 'checking' OR expires_at <= statement_timestamp())
           ORDER BY issued_at DESC, ticket_id OFFSET $3)`,
        [...world, FINISHED_TICKETS_KEPT],
      );
      await this.client.query(
        `INSERT INTO clockgrove.media_desk_tickets
           (tenant_id,world_id,ticket_id,principal_id,kind,state,issued_at,expires_at)
         VALUES ($1,$2,$3,$4,$5,'checking',statement_timestamp(),
           statement_timestamp() + make_interval(secs => $6))`,
        [...world, ticket.id, authorization.principalId, ticket.kind, ticket.lifetimeS],
      );
      return undefined;
    });
  }

  async list(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
  ): Promise<readonly MediaTicketRow[]> {
    const { rows } = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      () =>
        this.client.query(
          `SELECT ${TICKET_COLUMNS} FROM clockgrove.media_desk_tickets
           WHERE tenant_id=$1 AND world_id=$2 ORDER BY issued_at DESC, ticket_id LIMIT $3`,
          [scope.tenantId, scope.worldId, FINISHED_TICKETS_KEPT],
        ),
    );
    return (rows as TicketRecord[]).map(ticketRow);
  }

  async find(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    id: string,
  ): Promise<MediaTicketRow | undefined> {
    const { rows } = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      () =>
        this.client.query(
          `SELECT ${TICKET_COLUMNS} FROM clockgrove.media_desk_tickets
           WHERE tenant_id=$1 AND world_id=$2 AND ticket_id=$3`,
          [scope.tenantId, scope.worldId, id],
        ),
    );
    const row = rows[0] as TicketRecord | undefined;
    return row && ticketRow(row);
  }

  // The runtime role can't change a row, so an answer is a delete and an insert in one transaction.
  async answer(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    id: string,
    answer: MediaTicketAnswer,
  ): Promise<MediaTicketRow | "used" | "mismatch" | undefined> {
    const key = [scope.tenantId, scope.worldId, id];
    return withClientTransaction(this.client, { authorization }, async () => {
      // Answers to one ticket run one after another, so only the first is taken.
      await this.client.query(
        "SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended('media_desk_ticket' || '/' || $1 || '/' || $2 || '/' || $3, 1929))",
        key,
      );
      const { rows } = await this.client.query(
        `SELECT ${TICKET_COLUMNS}, issued_at, expires_at FROM clockgrove.media_desk_tickets
         WHERE tenant_id=$1 AND world_id=$2 AND ticket_id=$3`,
        key,
      );
      const row = rows[0] as (TicketRecord & { issued_at: Date; expires_at: Date }) | undefined;
      if (row === undefined) return undefined;
      const next = answerTicket(ticketRow(row), answer);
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
  /** `open` when the world's space is open to strangers, else `invited`. */
  mode(scope: RuntimeScope, context: TrustedExecutionContext): Promise<WorldMode>;
  /** The pack's bringing rules as the deployment's cap lowers them; undefined, none. */
  bringing(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
  ): Promise<BringingView | undefined>;
  items<T>(operation: (items: MediaItems) => Promise<T>): Promise<T>;
  tickets<T>(operation: (tickets: MediaTickets) => Promise<T>): Promise<T>;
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

export type MediaRoute =
  | "status"
  | "consent"
  | "ticket"
  | "report"
  | "receipt"
  | "collect"
  | "erase";
/**
 * `open` and `file` are the opening of what was played or brought; `open` also answers in a world
 * without a desk, for what its pack's author put there.
 */
export type MediaPath = MediaRoute | "open" | "file";
export const MEDIA_ROUTES: Readonly<Record<string, MediaPath>> = {
  "/v1/runtime/media/status": "status",
  "/v1/runtime/media/consent": "consent",
  "/v1/runtime/media/report": "report",
  "/v1/runtime/media/ticket": "ticket",
  "/v1/runtime/media/receipt": "receipt",
  "/v1/runtime/media/collect": "collect",
  "/v1/runtime/media/open": "open",
  "/v1/runtime/media/file": "file",
  "/v1/runtime/media/erase": "erase",
};

export interface MediaRequest {
  readonly scope: RuntimeScope;
  readonly kind?: MediaKind;
  readonly receipt?: string;
  readonly item?: string;
  /** Erase: the brought thing, by its id in the world, in place of its item. */
  readonly thing?: string;
  /** Receipt (optional), report and collect: the ticket the answer is for. */
  readonly ticketId?: string;
  /** Consent: the version of the notice the player says yes to, or false to take the yes back. */
  readonly agree?: string | false;
  /** Open and file: the caller's own play, and what their app can present (`text` when it doesn't say). */
  readonly event?: string;
  readonly presents?: ClientPresents;
  /** Report: what the desk answered, or `unreachable`. */
  readonly outcome?: MediaOutcome;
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

/** The author's filters as the ticket carries them to the desk; the pack alone sets them. */
export function mediaFilters(view: BringingView): MediaFilters {
  const { violence, hate, badLanguage } = view.filters;
  return { violence, hate, words: badLanguage === null ? null : [...badLanguage] };
}

const scopeKeys = ["version", "tenantId", "worldId", "timelineId", "spaceId"];
const routeKeys: Record<MediaPath, readonly string[]> = {
  status: [],
  consent: ["agree"],
  ticket: ["kind"],
  report: ["ticketId", "outcome"],
  receipt: ["receipt"],
  collect: ["ticketId"],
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
  // An erase names its item, or the receipt that proves the item the sender's, for one the
  // world never kept, or the thing it became.
  const other = route === "erase" && ["receipt", "thing"].find((field) => field in v);
  // A file is asked for by the caller's play, or by the item they brought.
  const fields = other ? [other] : route === "file" && "item" in v ? ["item"] : routeKeys[route];
  const opens = route === "open" || route === "file";
  const optional = route === "receipt" ? ["ticketId"] : opens ? ["presents"] : [];
  exactKeys(v, [...scopeKeys, ...fields], optional, "media");
  literalVersion(v.version, 1, "media.version");
  const scope = decodeBrowserScope({
    tenantId: v.tenantId,
    worldId: v.worldId,
    timelineId: v.timelineId,
    spaceId: v.spaceId,
  }) as RuntimeScope;
  if (route === "status") return { scope };
  if (route === "ticket") return { scope, kind: literal(v.kind, ["photo", "sound"], "media.kind") };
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
  if (route === "report")
    return {
      scope,
      ticketId: uuid(v.ticketId, "media.ticketId", "ticket id"),
      outcome: literal(v.outcome, MEDIA_OUTCOMES, "media.outcome"),
    };
  if (route === "collect")
    return { scope, ticketId: uuid(v.ticketId, "media.ticketId", "ticket id") };
  if (fields[0] === "receipt")
    return {
      scope,
      receipt: string(v.receipt, "media.receipt"),
      ...(v.ticketId !== undefined && {
        ticketId: uuid(v.ticketId, "media.ticketId", "ticket id"),
      }),
    };
  if (fields[0] === "thing") return { scope, thing: decodeOpaqueId(v.thing, "ObjectId") };
  return { scope, item: uuid(v.item, "media.item", "desk item id") };
}

export interface MediaAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
  /** An erased item's thing that still stands in this place: the caller's `visitor.withdraw` takes it out. */
  readonly withdraw?: string;
}

const refused = (status: number, error: string): MediaAnswer => ({ status, body: { error } });

/** Why the world gave no ticket, each in plain words. */
const TICKET_REFUSALS = {
  media_consent_needed:
    "Read what happens to what you bring, and say yes to it, before you send anything.",
  media_not_allowed: "This world doesn't take this kind of file.",
  media_player_muted: "You can't bring things into this world while a moderator has muted you.",
  media_player_limit: "You've brought as many of these as this world lets one player bring.",
  media_world_limit: "This world has taken as many of these as it can hold.",
} as const;
const noTicket = (error: keyof typeof TICKET_REFUSALS): MediaAnswer => ({
  status: 403,
  body: { error, reason: TICKET_REFUSALS[error] },
});

/** A ticket's answer as the player hears it. */
function answered(result: MediaTicketRow | "used" | "mismatch" | undefined): MediaAnswer {
  if (result === undefined) return refused(404, "media_ticket_not_found");
  if (result === "used") return refused(409, "media_ticket_used");
  if (result === "mismatch") return refused(422, "media_receipt_refused");
  return { status: 200, body: { ticket: followTicket(result) } };
}

/** The desk's receipt, or undefined when it is not one for this world and sender. */
async function checkedReceipt(
  port: MediaDeskPort,
  world: MediaWorld,
  token: string,
  sender: string,
  anyAge = false,
): Promise<MediaReceipt | undefined> {
  try {
    return await port.signer.receipt(world, token, sender, { anyAge });
  } catch (error) {
    if (error instanceof MediaReceiptRefusedError) return;
    throw error;
  }
}

/**
 * Sends the desk an erase request for the item, waiting at most 30 s; true only once the desk
 * answers `200 { erased: true }`.
 */
export async function deskErase(
  port: DeskAccess,
  world: MediaWorld,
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
 * Whether the desk says the owner's budget is spent, waiting at most 2 s. A desk that does not
 * answer `200 { spent: boolean }` in time is read as not spent: it checks again itself.
 */
export async function deskBudgetSpent(
  port: MediaDeskPort,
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

/**
 * What the desk answered an upload through its page, as the desk's `/upload/answer` names it, and
 * the id of the item the ticket gives, whichever way the file was sent and however long ago.
 */
type DeskPageAnswer = { readonly item: string } & (
  | { readonly status: "waiting" }
  | { readonly status: "passed"; readonly receipt: string }
  | { readonly status: "refused"; readonly category: string }
);

/**
 * Asks the desk, waiting at most 10 s, what it answered the sender's page upload on `ticket`;
 * undefined when it can't be reached or answers outside its contract.
 */
export async function deskPageAnswer(
  port: DeskAccess,
  world: MediaWorld,
  sender: string,
  ticket: string,
): Promise<DeskPageAnswer | undefined> {
  const request = await port.signer.answer(world, sender, ticket);
  try {
    const answer = await port.fetch(`${port.url}/upload/answer`, {
      method: "POST",
      headers: { authorization: `Bearer ${request}` },
      signal: AbortSignal.timeout(PAGE_ANSWER_TIMEOUT_MS),
    });
    if (answer.status !== 200) return;
    const body = (await answer.json()) as Record<string, unknown>;
    const { item } = body;
    if (typeof item !== "string" || !ITEM_ID.test(item)) return;
    if (body.status === "waiting") return { item, status: "waiting" };
    if (body.status === "passed" && typeof body.receipt === "string")
      return { item, status: "passed", receipt: body.receipt };
    if (body.status === "refused" && typeof body.category === "string")
      return { item, status: "refused", category: body.category };
  } catch {
    // Unreachable, timed out or not JSON: no answer.
  }
  return undefined;
}

/** A ticket as collect answers it: with the item's words and what was kept once it passed. */
async function collected(
  port: MediaDeskPort,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  row: MediaTicketRow | undefined,
): Promise<MediaAnswer> {
  if (row === undefined) return refused(404, "media_ticket_not_found");
  const ticket = followTicket(row);
  const item =
    row.state === "passed"
      ? await port.items((store) => store.find(authorization, scope, row.item as string))
      : undefined;
  // An item erased since is no longer in the world: the ticket alone says it passed.
  if (item === undefined || item.state === "erased") return { status: 200, body: { ticket } };
  return {
    status: 200,
    body: { ticket, words: item.words, kept: item.state === "kept" ? "file" : "words" },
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

/** One media route for an authorized member; the caller has checked the scope and the persona. */
export async function answerMedia(
  port: MediaDeskPort,
  route: MediaRoute,
  input: MediaRequest,
  context: TrustedExecutionContext,
  authorization: RuntimeAuthorizationContext,
): Promise<MediaAnswer> {
  const sender = context.principalId;
  const { scope } = input;
  if (route === "status" || route === "consent") {
    // The notice as the rules stand now; a yes to other words is no yes.
    const bringing = await port.bringing(scope, context);
    const notice = await mediaNotice(bringing, port.expires);
    if (route === "consent") {
      if (input.agree === false)
        await port.tickets((store) => store.withdraw(authorization, scope));
      else if (input.agree !== notice.version)
        return { status: 409, body: { error: "media_notice_changed", notice } };
      else {
        const findersOpen = keepsFiles(bringing);
        await port.tickets((store) =>
          store.agree(authorization, scope, notice.version, findersOpen),
        );
      }
      return { status: 200, body: { agreed: input.agree !== false } };
    }
    const [agreed, tickets] = await port.tickets(
      async (store) =>
        [await store.agreed(authorization, scope), await store.list(authorization, scope)] as const,
    );
    return {
      status: 200,
      body: { notice, agreed: agreed === notice.version, tickets: tickets.map(followTicket) },
    };
  }
  if (route === "report") {
    const outcome = input.outcome as MediaOutcome;
    const state = (NOT_CHECKED as readonly string[]).includes(outcome) ? "unchecked" : "refused";
    return answered(
      await port.tickets((store) =>
        store.answer(authorization, scope, input.ticketId as string, { state, outcome }),
      ),
    );
  }
  if (route === "ticket") {
    const kind = input.kind as MediaKind;
    const view = await port.bringing(scope, context);
    // No ticket before the player said yes to the notice as it stands now.
    const notice = await mediaNotice(view, port.expires);
    const agreed = await port.tickets((store) => store.agreed(authorization, scope));
    if (agreed !== notice.version) return noTicket("media_consent_needed");
    // Only a kind the world's bringing rules let members bring gets a ticket, and the ticket
    // carries what the rules let the desk keep of it.
    const keep = bringable(view, kind);
    const rule = kind === "photo" ? view?.photograph : view?.recording;
    if (view === undefined || keep === undefined || rule === undefined)
      return noTicket("media_not_allowed");
    const id = crypto.randomUUID();
    const refusal = await port.tickets((store) =>
      store.issue(authorization, scope, { id, kind, lifetimeS: UPLOAD_LIFETIME_S }, rule),
    );
    if (refusal !== undefined) return noTicket(`media_${refusal}`);
    const mode = await port.mode(scope, context);
    const ticket = await port.signer.ticket(
      scope,
      sender,
      kind,
      mode,
      keep,
      mediaFilters(view),
      id,
    );
    return {
      status: 200,
      body: {
        ticket,
        ticketId: id,
        mode,
        deskUrl: `${port.url}/intake`,
        // The desk's one-time upload page; the ticket rides in the fragment, which no server sees.
        pageUrl: `${port.url}/upload#${ticket}`,
        expiresInS: UPLOAD_LIFETIME_S,
      },
    };
  }
  if (route === "receipt") {
    const receipt = await checkedReceipt(port, scope, input.receipt as string, sender);
    if (receipt === undefined) return refused(422, "media_receipt_refused");
    // A receipt that names its ticket answers it: only the player's own, and only once.
    const ticketId = input.ticketId;
    const passed = { state: "passed", kind: receipt.kind, item: receipt.item } as const;
    if (ticketId !== undefined) {
      const ticket = await port.tickets((store) => store.find(authorization, scope, ticketId));
      const next = ticket && answerTicket(ticket, passed);
      if (typeof next !== "object") return answered(next);
    }
    const follow = (answer: MediaTicketAnswer) =>
      ticketId === undefined
        ? undefined
        : port.tickets((store) => store.answer(authorization, scope, ticketId, answer));
    const existing = await port.items((store) => store.find(authorization, scope, receipt.item));
    if (existing?.state === "erased") return refused(410, "media_item_erased");
    // The rules as they are now decide what stays, whatever the world already has: under `words`
    // the world keeps the words, with no rule for the kind nothing. The desk holds a file only for
    // a `file` receipt whose item the world hasn't reduced to its words; that file is erased, and
    // confirmed gone, before anything less than `file` is recorded, so no row the world writes here
    // ever names a file its rules don't let it keep. What the rules no longer take at all is erased
    // whole, with the thing it became if it was brought.
    const view = await port.bringing(scope, context);
    const keeps = bringable(view, receipt.kind);
    const rule = receipt.kind === "photo" ? view?.photograph : view?.recording;
    const dropped = async (outcome: string, answer: MediaAnswer): Promise<MediaAnswer> => {
      const gone = await eraseItem(port, authorization, scope, receipt.item, receipt, sender);
      if ("refusal" in gone) return gone.refusal;
      await follow({ state: "refused", outcome });
      return { ...answer, ...(gone.brought?.here && { withdraw: gone.brought.thing }) };
    };
    if (keeps === undefined || rule === undefined)
      return dropped("not-allowed", refused(403, "media_not_allowed"));
    const fileAtDesk = receipt.keep === "file" && existing?.state !== "words";
    if (fileAtDesk && keeps !== "file" && !(await deskErase(port, scope, sender, receipt.item)))
      return refused(502, "media_desk_unreachable");
    const wanted = fileAtDesk && keeps === "file" ? "kept" : "words";
    // A new item takes a place under the player's and the world's limits as a ticket does, counted
    // with the insert, so neither a ticket answered early nor one that ran out lets a player keep
    // more than the limits allow; its own ticket, still being checked, is the place it takes. The
    // insert and the erased marker share the item's key, so an erased item never comes back.
    const room = { limits: rule, ...(ticketId !== undefined && { ticket: ticketId }) };
    const state = await port.items(async (store) => {
      const held = await store.keep(authorization, scope, receipt, wanted, room);
      if (wanted === "kept" || held !== "kept") return held;
      await store.settle(authorization, scope, receipt, "words");
      return store.keep(authorization, scope, receipt, wanted);
    });
    // No room: the world keeps only the erased marker, so the receipt is spent.
    if (state !== "kept" && state !== "words" && state !== "erased")
      return dropped(state.replace("_", "-"), noTicket(`media_${state}`));
    if (state === "erased") return refused(410, "media_item_erased");
    await follow(passed);
    return {
      status: 200,
      body: {
        item: receipt.item,
        kind: receipt.kind,
        words: receipt.words,
        kept: state === "kept" ? "file" : "words",
      },
    };
  }
  if (route === "collect") {
    const ticketId = input.ticketId as string;
    const find = () => port.tickets((store) => store.find(authorization, scope, ticketId));
    const row = await find();
    // Only the caller's own ticket: another player's reads as none.
    if (row === undefined) return refused(404, "media_ticket_not_found");
    let withdraw: string | undefined;
    // The desk is asked only while its answer can still change the ticket: one being checked, or
    // one that ran out or couldn't be checked, since a receipt still passes those.
    if (row.state === "checking" || row.state === "unchecked") {
      const answer = await deskPageAnswer(port, scope, sender, ticketId);
      if (answer === undefined) return refused(502, "media_desk_unreachable");
      if (answer.status === "passed") {
        // Recorded exactly as a receipt the player brought, with its ticket; a refusal for want of
        // room or rules marks the ticket refused, and any other leaves it as it was.
        const kept = await answerMedia(
          port,
          "receipt",
          { scope, receipt: answer.receipt, ticketId },
          context,
          authorization,
        );
        if (kept.status !== 200 && kept.status !== 403) return kept;
        withdraw = kept.withdraw;
      } else if (answer.status === "refused") {
        // As a report, but in the desk's own word; a category the world doesn't know wasn't judged.
        const known = (MEDIA_OUTCOMES as readonly string[]).includes(answer.category);
        const outcome = known ? answer.category : "check-failed";
        const state = (NOT_CHECKED as readonly string[]).includes(outcome)
          ? "unchecked"
          : "refused";
        await port.tickets((store) =>
          store.answer(authorization, scope, ticketId, { state, outcome }),
        );
      }
    }
    const answer = await collected(port, authorization, scope, await find());
    return withdraw === undefined ? answer : { ...answer, withdraw };
  }
  const asked = scope as MediaDeletionScope;
  // An erase names a kept item, or brings the desk's receipt, of any age, for one the world never
  // kept: a sender who lost the race to register it can still have it erased.
  let target: MediaReceipt | undefined;
  let brought: DeletableMedia | undefined;
  if (input.receipt !== undefined) {
    target = await checkedReceipt(port, scope, input.receipt, sender, true);
    if (target === undefined) return refused(422, "media_receipt_refused");
    brought = await port.brought?.find(authorization, asked, target.item);
  } else {
    brought = await port.brought?.find(authorization, asked, (input.item ?? input.thing) as string);
    const item = input.item ?? brought?.item;
    const found =
      item === undefined
        ? undefined
        : await port.items((store) => store.find(authorization, scope, item));
    if (found !== undefined && found.state !== "erased") target = found;
    else if (brought === undefined || !(brought.held || brought.here || brought.elsewhere))
      return refused(404, "media_item_not_found");
  }
  // The desk knows the item as its sender's, whoever deletes it. One already erased, whose thing is
  // still there because its withdrawal was lost, has nothing left at the desk.
  const item = target?.item ?? brought!.item;
  const heldAs = target ? sender : brought!.held ? brought!.sender : undefined;
  const gone = await eraseItem(port, authorization, scope, item, target, heldAs);
  if ("refusal" in gone) return gone.refusal;
  if (gone.brought === undefined) return { status: 200, body: { erased: true } };
  const { here, elsewhere, thing } = gone.brought;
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
  if (own?.state !== "kept") return undefined;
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
