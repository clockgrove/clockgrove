// Player uploads are admitted before any bytes are passed to the isolated check command.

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
  MEDIA_REFUSAL_SENTENCES,
  type MediaEntitlements,
  type MediaPresentation,
  mediaEntitlements,
  type MediaKind as PresentationKind,
  record,
  string,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import type { R2BucketLike, R2ObjectEraser } from "@clockgrove/persistence";
import {
  type DeletableMedia,
  MEDIA_ITEM_LOCK,
  type MediaDeletionScope,
  type PostgreSqlClient,
  withClientTransaction,
} from "@clockgrove/persistence";
import { type Intake, takePlayerMedia, type Upload } from "./player-media-intake.js";
import type { RuntimeScope } from "./types.js";

/** How long an upload the world hasn't answered keeps its place. */
const UPLOAD_LIFETIME_S = 600;
// Decision: 10 MiB of AAC at 24 kbps is under an hour, and an hour of speech is under 10,000 words.
export const MAX_WORDS = 65_536;
const ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
// Keep the established upload deadline, including time to stream the request.
const INTAKE_TIMEOUT_MS = 75_000;
// Decision: a check usually ends in seconds. A sender waits at most 20 s for it once their whole file
// is with the world, within the minute most apps wait for a tool; after that they ask again.
const VERDICT_TIMEOUT_MS = 20_000;
/** The per-kind upload limits, before and during streaming. */
export const MAX_SENT_BYTES = { photo: 25 * 1024 * 1024, sound: 10 * 1024 * 1024 } as const;
export type MediaKind = "photo" | "sound";
export type WorldMode = "invited" | "open";
/** What the world may keep of an item, from the world's bringing rules: its file, or only words. */
export type MediaKeep = "file" | "words";
/** The author's optional filters, included in each intake request: `words` null when bad language is off. */
export interface MediaFilters {
  readonly violence: boolean;
  readonly hate: boolean;
  readonly words: readonly string[] | null;
}

type TranscriptTimes = readonly (readonly [offset: number, startMs: number, endMs: number])[];

export function validTimes(value: unknown, words: string): value is TranscriptTimes {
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
  /** `words`: the world kept no file and confirmed every copy erased. */
  readonly keep: MediaKeep;
  readonly words: string;
}

export interface MediaWorld {
  readonly tenantId: string;
  readonly worldId: string;
}
export type MediaItemState = "kept" | "words" | "erased";

export interface MediaItem extends MediaReceipt {
  readonly state: MediaItemState;
  /** Being erased, as a torn thing's item is: nobody reads its words or opens its file any more. */
  readonly closed?: true;
}

// A receipt lives 7 days from before its item's erase; the marker outlives it, with a day to spare.
const ERASED_MARKER_DAYS = 8;

/** How long the world holds an upload its sender neither collects nor brings, as the notice says. */
const COLLECT_WITHIN_H = 24;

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
   * Queues the caller's own item, by its id, its thing's or its upload's, to be erased though they are
   * no longer of the world; the item, or undefined for any other and for a member.
   */
  eraseFormer?(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    key: string,
  ): Promise<string | undefined>;
  /**
   * Records thin the world erased an item's file: `words` keeps the words of a `kept` or absent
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
    "SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended('media_uploads' || '/' || $1 || '/' || $2 || '/' || $3, 1929))",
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
  const { rows } = await client.query("SELECT clockgrove.media_room($1,$2,$3) AS room", world);
  const room = (rows[0] as { room: { muted: boolean; mine: number; world: number } | null }).room;
  if (room === null) throw new Error("file capacity unavailable");
  if (room.muted) return "player_muted";
  const own =
    upload === undefined
      ? 0
      : (
          await client.query(
            `SELECT 1 AS own FROM clockgrove.media_uploads WHERE tenant_id=$1 AND world_id=$2
               AND kind=$3 AND upload_id=$4 AND state='checking' AND expires_at > statement_timestamp()`,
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
    return withClientTransaction(this.client, { authorization }, () =>
      this.keepInTransaction(authorization, scope, receipt, state, room),
    );
  }

  /** Called inside the check settlement with the player's authorization installed. */
  async keepInTransaction(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    receipt: MediaReceipt,
    state: "kept" | "words",
    room?: { readonly limits: MediaLimits; readonly upload: string },
  ): Promise<MediaItemState | MediaSendRefusal> {
    // The kind's lock before the item's, as everywhere, so the count and the insert are one step.
    if (room !== undefined) await lockKind(this.client, scope, receipt.kind);
    await this.lockItem(scope, receipt.item);
    if (room !== undefined) {
      const { rows } = await this.client.query(
        "SELECT 1 AS held FROM clockgrove.media_items WHERE tenant_id=$1 AND world_id=$2 AND item_id=$3",
        [scope.tenantId, scope.worldId, receipt.item],
      );
      const refusal =
        rows.length === 0
          ? await noRoom(this.client, scope, receipt.kind, room.limits, room.upload)
          : undefined;
      if (refusal !== undefined) return refusal;
    }
    await this.client.query(
      `INSERT INTO clockgrove.media_items
           (tenant_id,world_id,item_id,principal_id,kind,words,state,times,collect_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $9 THEN statement_timestamp()+make_interval(hours => ${COLLECT_WITHIN_H}) END) ON CONFLICT DO NOTHING`,
      [
        scope.tenantId,
        scope.worldId,
        receipt.item,
        authorization.principalId,
        receipt.kind,
        receipt.words,
        state,
        receipt.times ? JSON.stringify(receipt.times) : null,
        room !== undefined,
      ],
    );
    const { rows } = await this.client.query(
      "SELECT state FROM clockgrove.media_items WHERE tenant_id=$1 AND world_id=$2 AND item_id=$3",
      [scope.tenantId, scope.worldId, receipt.item],
    );
    return (rows[0] as { state?: MediaItemState } | undefined)?.state ?? "erased";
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
          `SELECT kind, words, times, state, clockgrove.media_closed(tenant_id, world_id, item_id) AS closed
             FROM clockgrove.media_items WHERE tenant_id=$1 AND world_id=$2 AND item_id=$3`,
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
    // Only a `kept` item has a file in the world.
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

  async eraseFormer(authorization: RuntimeAuthorizationContext, scope: RuntimeScope, key: string) {
    const { rows } = await withClientTransaction(this.client, { authorization }, () =>
      this.client.query("SELECT clockgrove.erase_former_media($1,$2,$3) AS item", [
        scope.tenantId,
        scope.worldId,
        key,
      ]),
    );
    return (rows[0] as { item: string | null }).item ?? undefined;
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
      `DELETE FROM clockgrove.media_items WHERE tenant_id=$1 AND world_id=$2 AND item_id=$3
         AND ($4 = 'erased' OR state = 'kept')`,
      [...key, state],
    );
    // `words` replaces a `kept` row and records an absent one; it never brings back an erased item.
    await this.client.query(
      `INSERT INTO clockgrove.media_items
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
        `DELETE FROM clockgrove.media_items WHERE tenant_id=$1 AND world_id=$2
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

// The services the media factory sends a file or its words to.
const PHOTO_SERVICES = [
  {
    service: "Amazon Rekognition (AWS)",
    does: "looks for nudity, bank cards, identity documents, children and readable text in a photo",
  },
  { service: "Anthropic", does: "describes a photo in a few plain sentences" },
];
const SOUND_SERVICES = [
  {
    service: "Deepgram through Vercel AI Gateway",
    does: "writes down what is said in a recording",
  },
];
const WORDS_SERVICE = {
  service: "Vercel AI Gateway, to the model the world's owner chooses",
  does: "reads the description or what was said for personal details and sexual content",
};

/** The notice for the kinds the world's rules let a player bring, as they stand now. */
export async function mediaNotice(
  view: BringingView | undefined,
  expires?: true,
  searchable = false,
  privateWorld = false,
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
      ? `The world deletes your file once it is checked, and only its description stays. You can read it, and so can the world's owner. Nobody else in this world can, unless you bring it into the world: then those in the room when it is shown or played, characters too, learn its words.${changed}`
      : `You, and the world's owner, whose world checks your file and keeps the clean copy in its own storage. Nobody else can open it unless you bring it into the world: then whoever finds it can show or play it, and open the file while signed in to the world. Those in the room, characters too, learn its words.${changed}`,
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
      ...(privateWorld
        ? ["When this private world is erased, your file and its words are erased with it."]
        : []),
      ...(expires
        ? [
            "What you bring stays in this game: when the game expires, its files and words are erased.",
          ]
        : [
            `An upload you neither collect nor bring into the world within ${COLLECT_WITHIN_H} hours is erased by itself.`,
          ]),
      `Erase anything you brought whenever you like (media erase): the world deletes the file and forgets its description. If you brought it into the world, it is taken out, and characters forget it. The world's owner can delete it too.${torn} Deleting can't undo copies in your own messages or saved by you or anyone who opened it, a line a character has already said about it, or your saved chat until it ends. A file that fails a check is deleted at once and nothing of it is kept. Taking back your yes stops new uploads, and others opening your files from then on; erase what you brought to remove that too.`,
    ].join(" "),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(words));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const version = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return { version, ...words };
}

/** The version of the notice a player says yes to now, if it says finders can open their files. */
export async function findersNotice(
  view: BringingView | undefined,
  expires?: true,
  searchable = false,
  privateWorld = false,
) {
  return keepsFiles(view)
    ? (await mediaNotice(view, expires, searchable, privateWorld)).version
    : undefined;
}

/** What the world answered a player's upload: one of its refusal categories. */
const CHECK_REFUSED = {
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
/** Messages for files that could not be checked. */
const NOT_CHECKED = {
  "check-failed": "This file couldn't be checked, so it was deleted and nothing was kept.",
  timeout: "Checking this file took too long, so it was deleted and nothing was kept.",
  busy: "Too many files are being checked right now. Please try again in a little while.",
  "checks-off": "This world isn't checking new files right now, so nothing was kept.",
  "photos-off": "Photos can't be accepted right now, so nothing was kept.",
  /** The world never had all of it. */
  unreachable:
    "It couldn't be checked just now, so nothing was kept. Carry on playing, and try again later.",
  /** The world had all of it, and its answer never came. */
  expired:
    "We never heard how its check went. Ask about it again, or delete it to be sure nothing is kept.",
} as const;
const NO_LONGER_ALLOWED =
  "This world no longer takes this kind of file, so it was deleted and nothing was kept.";
/** Why the world might discard a successful check. */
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
  ...CHECK_REFUSED,
  ...NOT_CHECKED,
  ...NOT_KEPT,
};

export function refusedUpload(category: string) {
  const judged = Object.hasOwn(CHECK_REFUSED, category);
  const state = judged ? "refused" : "unchecked";
  const outcome = judged || Object.hasOwn(NOT_CHECKED, category) ? category : "check-failed";
  return { state, outcome } as const;
}

export type MediaUploadState = "checking" | "passed" | "refused" | "unchecked";

/** An upload as its player follows it. */
export interface MediaUpload {
  readonly uploadId: string;
  readonly kind: MediaKind;
  readonly state: MediaUploadState;
  /** Refused or unchecked: what the world answered, or the world's own outcome (`NOT_CHECKED`, `NOT_KEPT`). */
  readonly outcome?: string;
  /** Passed: the item the world's receipt named. */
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
 * it may still pass one that ran out or couldn't be checked, since the world did check it, and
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
  /** Acknowledge a passed item only on explicit collection, never on send. */
  collect?(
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

const UPLOAD_COLUMNS = `upload_id, kind, state, outcome, item_id,
  (state = 'checking' AND expires_at <= statement_timestamp()) AS expired`;

interface UploadRecord {
  upload_id: string;
  kind: MediaKind;
  state: MediaUploadState;
  outcome: string | null;
  item_id: string | null;
  expired: boolean;
}

const uploadRow = (row: UploadRecord): MediaUploadRow => ({
  uploadId: row.upload_id,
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
          "SELECT notice FROM clockgrove.media_consents WHERE tenant_id=$1 AND world_id=$2",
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
        "DELETE FROM clockgrove.media_consents WHERE tenant_id=$1 AND world_id=$2",
        [scope.tenantId, scope.worldId],
      );
      await this.client.query(
        `INSERT INTO clockgrove.media_consents (tenant_id,world_id,principal_id,notice,finders_open)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [scope.tenantId, scope.worldId, authorization.principalId, notice, findersOpen],
      );
    });
  }

  async withdraw(authorization: RuntimeAuthorizationContext, scope: RuntimeScope): Promise<void> {
    await withClientTransaction(this.client, { authorization }, () =>
      this.client.query(
        "DELETE FROM clockgrove.media_consents WHERE tenant_id=$1 AND world_id=$2",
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
        `DELETE FROM clockgrove.media_uploads WHERE tenant_id=$1 AND world_id=$2 AND upload_id IN (
           SELECT upload_id FROM clockgrove.media_uploads WHERE tenant_id=$1 AND world_id=$2
             AND (state <> 'checking' OR expires_at <= statement_timestamp())
           ORDER BY issued_at DESC, upload_id OFFSET $3)`,
        [...world, FINISHED_UPLOADS_KEPT],
      );
      await this.client.query(
        `INSERT INTO clockgrove.media_uploads
           (tenant_id,world_id,upload_id,principal_id,kind,state,issued_at,expires_at)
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
          `SELECT ${UPLOAD_COLUMNS} FROM clockgrove.media_uploads
           WHERE tenant_id=$1 AND world_id=$2 ORDER BY issued_at DESC, upload_id LIMIT $3`,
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
          `SELECT ${UPLOAD_COLUMNS} FROM clockgrove.media_uploads
           WHERE tenant_id=$1 AND world_id=$2 AND upload_id=$3`,
          [scope.tenantId, scope.worldId, id],
        ),
    );
    const row = rows[0] as UploadRecord | undefined;
    return row && uploadRow(row);
  }

  async collect(authorization: RuntimeAuthorizationContext, scope: RuntimeScope, id: string) {
    const { rows } = await withClientTransaction(this.client, { authorization }, () =>
      this.client.query(
        `SELECT ${UPLOAD_COLUMNS} FROM clockgrove.media_uploads
       WHERE tenant_id=$1 AND world_id=$2 AND upload_id=$3
         AND (state <> 'passed' OR clockgrove.collect_player_item(tenant_id,world_id,item_id))`,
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
    return withClientTransaction(this.client, { authorization }, () =>
      this.answerInTransaction(authorization, scope, id, answer),
    );
  }

  /** Called inside the check settlement with the player's authorization installed. */
  async answerInTransaction(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    id: string,
    answer: MediaUploadAnswer,
  ): Promise<MediaUploadRow | "used" | "mismatch" | undefined> {
    const key = [scope.tenantId, scope.worldId, id];
    // Answers to one upload run one after another, so only the first is taken.
    await this.client.query(
      "SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended('media_upload' || '/' || $1 || '/' || $2 || '/' || $3, 1929))",
      key,
    );
    const { rows } = await this.client.query(
      `SELECT ${UPLOAD_COLUMNS}, issued_at, expires_at FROM clockgrove.media_uploads
         WHERE tenant_id=$1 AND world_id=$2 AND upload_id=$3`,
      key,
    );
    const row = rows[0] as (UploadRecord & { issued_at: Date; expires_at: Date }) | undefined;
    if (row === undefined) return undefined;
    const next = answerUpload(uploadRow(row), answer);
    if (typeof next === "string") return next;
    await this.client.query(
      "DELETE FROM clockgrove.media_uploads WHERE tenant_id=$1 AND world_id=$2 AND upload_id=$3",
      key,
    );
    await this.client.query(
      `INSERT INTO clockgrove.media_uploads
           (tenant_id,world_id,upload_id,principal_id,kind,state,outcome,item_id,issued_at,expires_at)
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
  }
}

export interface PlayerMediaAccess {
  intake: Intake & { bucket: R2BucketLike & R2ObjectEraser };
  asset?(id: string): Promise<Response>;
}
export interface PlayerMediaPort extends PlayerMediaAccess {
  take?(input: Upload): Promise<{ appealToken?: string }>;
  expiresWithWorld?(scope: RuntimeScope, context: TrustedExecutionContext): Promise<boolean>;
  searchable?(scope: RuntimeScope, context: TrustedExecutionContext): Promise<boolean>;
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
   * Records that the caller may delete the item, before the world is asked, so they complete the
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
 * without uploads, for what its pack's author put there.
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
  readonly appealToken?: string;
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

/** The author's filters as sent to the factory; the pack alone sets them. */
export function mediaFilters(view: BringingView): MediaFilters {
  const { violence, hate, badLanguage } = view.filters;
  return { violence, hate, words: badLanguage === null ? null : [...badLanguage] };
}

const scopeKeys = ["version", "tenantId", "worldId", "timelineId", "spaceId"];
export type MemberMediaPath = MediaPath | "appeal" | "appeal-status";
const routeKeys: Record<MemberMediaPath, readonly string[]> = {
  appeal: ["appealToken"],
  "appeal-status": ["appealToken"],
  status: [],
  consent: ["agree"],
  send: ["kind"],
  collect: ["uploadId"],
  open: ["event"],
  file: ["event"],
  erase: ["item"],
};

export const mediaId = (value: unknown, path: string, what: string): string => {
  const text = string(value, path);
  if (!ITEM_ID.test(text)) throw new ContractDecodeError(path, `expected a ${what}`);
  return text;
};

export function decodeMediaRequest(route: MemberMediaPath, value: unknown): MediaRequest {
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
  if (route === "appeal" || route === "appeal-status")
    return { scope, appealToken: mediaId(v.appealToken, "media.appealToken", "appeal token") };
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
        ? { item: mediaId(v.item, "media.item", "media item id") }
        : { event: decodeOpaqueId(v.event, "EventId", "media.event") }),
      ...(v.presents !== undefined && {
        presents: literal(v.presents, CLIENT_PRESENTS, "media.presents"),
      }),
    };
  if (fields[0] === "uploadId")
    return { scope, uploadId: mediaId(v.uploadId, "media.uploadId", "upload id") };
  if (fields[0] === "thing") return { scope, thing: decodeOpaqueId(v.thing, "ObjectId") };
  return { scope, item: mediaId(v.item, "media.item", "media item id") };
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
  /** An erased item's thing that stands in another place, queued for the world to take out there. */
  readonly queued?: string;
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
/** Presentation rights only. The world admits paid work against its budget at request time. */
export function readMediaSettings(
  {
    allowed,
    granted,
  }: { allowed: readonly PresentationKind[]; granted: readonly PresentationKind[] | undefined },
  { presents = "text", forms }: MediaPresentation,
) {
  const media = mediaEntitlements(allowed, granted, { presents, budgetSpent: false });
  return { media, ...(forms?.length ? { forms } : {}) };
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

async function passToCheck(
  take: (
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
  ) => Promise<{ appealToken?: string }>,
  { body, length }: { body: ReadableStream<Uint8Array>; length: string | null },
  limit: number,
) {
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
          // The request is dropped, not ended: a file cut short must never look whole to the world.
          waiting.abort();
          controller.error(error);
        }
      },
    },
    { highWaterMark: 0 },
  );
  try {
    return await take(counted, waiting.signal);
  } catch {
    // Unreachable, cut off or not JSON: what the world saw of the file says which.
  } finally {
    clearTimeout(timer);
    // A check that answered before the whole file came wants no more of it.
    if (!whole) {
      waiting.abort();
      await reader.cancel().catch(() => undefined);
    }
  }

  return size > limit ? "too-large" : "not-taken";
}
/** An upload as collect answers it: with the item's words and what was kept once it passed. */
async function collected(
  port: PlayerMediaPort,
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

// Erasing the item records the storage obligation in the same transaction.
async function eraseItem(
  port: PlayerMediaPort,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  item: string,
  own: MediaReceipt | undefined,
): Promise<{ readonly refusal: MediaAnswer } | { readonly brought?: DeletableMedia }> {
  const asked = scope as MediaDeletionScope;
  if (port.brought !== undefined && !(await port.brought.begin(authorization, asked, item)))
    return { refusal: refused(404, "media_item_not_found") };
  if (port.brought === undefined) {
    if (own !== undefined)
      await port.items((store) => store.settle(authorization, scope, own, "erased"));
    return {};
  }
  // Looked up again as it is forgotten: a bring may have come in while the world was asked.
  const brought = await port.brought.forget(authorization, asked, item, own);
  return brought === undefined ? {} : { brought };
}

/**
 * One media route for an authorized member; the caller has checked the scope and the persona. `file`
 * is what a `send` brings: nothing of it is read before every check here has passed.
 */
export async function answerMedia(
  port: PlayerMediaPort,
  route: MediaRoute,
  input: MediaRequest,
  context: TrustedExecutionContext,
  authorization: RuntimeAuthorizationContext,
  file?: SentFile,
  privateWorld = false,
): Promise<MediaAnswer> {
  const sender = context.principalId;
  const { scope } = input;
  if (route === "status" || route === "consent") {
    // The notice as the rules stand now; a yes to other words is no yes.
    const bringing = await port.bringing(scope, context);
    const notice = await mediaNotice(
      bringing,
      port.expires,
      await port.searchable?.(scope, context),
      privateWorld,
    );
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
    const notice = await mediaNotice(
      view,
      port.expires,
      await port.searchable?.(scope, context),
      privateWorld,
    );
    const agreed = await port.uploads((store) => store.agreed(authorization, scope));
    if (agreed !== notice.version) return notTaken("media_consent_needed");
    // Only a kind the world's bringing rules let members bring is taken, and the world's request
    // carries what the rules let the world keep of it.
    const keep = bringable(view, kind);
    const rule = kind === "photo" ? view?.photograph : view?.recording;
    if (view === undefined || keep === undefined || rule === undefined)
      return notTaken("media_not_allowed");
    if (!file?.body) return refused(400, "media_file_missing");
    const limit = MAX_SENT_BYTES[kind];
    const tooLarge = { error: "media_too_large", reason: CHECK_REFUSED["too-large"] };
    if (Number(file.length) > limit) return { status: 413, body: tooLarge };
    const uploadId = crypto.randomUUID();
    const refusal = await port.uploads((store) =>
      store.issue(authorization, scope, { id: uploadId, kind, lifetimeS: UPLOAD_LIFETIME_S }, rule),
    );
    if (refusal !== undefined) return notTaken(`media_${refusal}`);
    const mode = privateWorld ? "invited" : await port.mode(scope, context);
    const filters = mediaFilters(view);

    const passed = await passToCheck(
      (body, signal) => {
        const request: Upload = {
          authorization,
          scope,
          sender,
          upload: uploadId,
          kind,
          mode,
          filters,
          keep,
          body,
          signal,
          async current() {
            const live = await port.bringing(scope, context);
            const keep = bringable(live, kind);
            const limits = kind === "photo" ? live?.photograph : live?.recording;
            return keep && limits ? { keep, limits } : undefined;
          },
        };
        return port.take ? port.take(request) : takePlayerMedia(port.intake, request);
      },
      { body: file.body, length: file.length },
      limit,
    );
    if (typeof passed === "string")
      await port.uploads((store) =>
        store.answer(
          authorization,
          scope,
          uploadId,
          refusedUpload(passed === "too-large" ? passed : "unreachable"),
        ),
      );
    const row = await port.uploads((store) => store.find(authorization, scope, uploadId));
    const answer = await collected(port, authorization, scope, row);
    if (passed === "too-large") return { status: 413, body: { ...tooLarge, ...answer.body } };
    return typeof passed === "string" || !passed.appealToken
      ? answer
      : { ...answer, body: { ...answer.body, appealToken: passed.appealToken } };
  }
  if (route === "collect") {
    const row = await port.uploads((store) =>
      store.collect
        ? store.collect(authorization, scope, input.uploadId!)
        : store.find(authorization, scope, input.uploadId!),
    );
    return collected(port, authorization, scope, row);
  }
  const asked = scope as MediaDeletionScope;
  let item = input.item;
  if (input.uploadId !== undefined) {
    const row = await port.uploads((store) => store.find(authorization, scope, input.uploadId!));
    if (row?.state === "checking" && !row.expired)
      return {
        status: 409,
        body: {
          error: "media_still_checking",
          reason: "This file is still being checked. Delete it once its check is over.",
        },
      };
    if (!row?.item) return refused(404, "media_item_not_found");
    item = row.item;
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

  const gone = await eraseItem(port, authorization, scope, target?.item ?? brought!.item, target);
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
    ...(elsewhere && { queued: thing }),
    ...(here && { withdraw: thing }),
  };
}

// What a player who just viewed or played a photo or recording may open of it (issue 1931): the
// file the world keeps, for one that was brought, or the asset the pack's author put there.
// All its words come with the answer, read from the play itself, so whenever the file can't be
// shown, it says why in plain words and nothing is lost. The file itself is only ever the answer to
// a request with the player's own credential, checked again each time: no address opens it.

/** How long after a play its player may open the file. Decision: long enough to look, and look again. */
export const OPEN_WITHIN_S = 300;

/** The media kind each medium is, as the world allows and grants them. */
export const MEDIUM_KINDS = { photograph: "picture", recording: "voice", film: "video" } as const;

/**
 * What was played: its words, and a brought item in the world that the player may open, the pack's
 * own asset, or neither. `late`: too long ago to open any file of it now.
 */
export interface Openable {
  readonly kind: keyof typeof MEDIUM_KINDS;
  readonly words: string;
  readonly late: boolean;
  readonly mediaId?: string | undefined;
  readonly assetId?: string | undefined;
  /** Whether the pack carries the asset's file, published by the world's deploy. */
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
/** The world gave no file this time. */
export const NO_FILE = "The file can't be opened just now, so it comes to you in words.";

/** What the player may open of `media` under `entitlements`, or why they have only its words. */
export function mediaOpening(
  media: Openable,
  entitlements: MediaEntitlements,
  uploads: PlayerMediaAccess | undefined,
): MediaOpening {
  const { mediaId, assetId, carried, words, late } = media;
  const kind = MEDIUM_KINDS[media.kind];
  const allowed = entitlements[kind];
  const only = (reason: string) => ({ kind, words, reason });
  if (!allowed.allowed) return only(MEDIA_REFUSAL_SENTENCES[allowed.reason]);
  if (mediaId === undefined && assetId === undefined) return only(WORDS_ONLY);
  if (late) return only(TOO_LATE);
  if (mediaId === undefined)
    return { kind, words, assetId: assetId!, ...(carried && uploads && { file: true as const }) };
  return uploads ? { kind, words, file: true } : only(NO_FILE);
}

/** The caller's own kept item, to open as what they brought; undefined for any other. */
export async function ownMedia(
  port: Pick<PlayerMediaPort, "items">,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  item: string,
): Promise<Openable | undefined> {
  const own = await port.items((store) => store.find(authorization, scope, item));
  if (own?.state !== "kept" || own.closed) return undefined;
  const kind = own.kind === "photo" ? "photograph" : "recording";
  return { kind, words: own.words, late: false, mediaId: item };
}

/** Only authorized, checked items and carried pack files reach storage. */
export async function mediaFile(
  media: Openable,
  entitlements: MediaEntitlements,
  uploads: PlayerMediaAccess,
  _world: MediaWorld,
  _sender: string,
): Promise<Response> {
  const refuse = (status: number, error: string, reason: string) =>
    Response.json({ error, reason }, { status, headers: { "cache-control": "no-store" } });
  const opening = mediaOpening(media, entitlements, uploads);
  if (!("file" in opening))
    return refuse(403, "media_file_refused", "reason" in opening ? opening.reason : WORDS_ONLY);
  const authored = media.mediaId === undefined;

  let answer: Response | undefined;
  try {
    if (authored) answer = await uploads.asset?.(media.assetId!);
    else {
      const object = await uploads.intake.bucket.get("player-media/" + media.mediaId);
      answer = object
        ? new Response(await object.arrayBuffer())
        : new Response(null, { status: 404 });
    }
  } catch {
    return refuse(502, "media_unavailable", NO_FILE);
  }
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
  // The file is unavailable. The author's own
  // is never deleted, so its words stand.
  if (answer?.status === 404 && !authored) return refuse(404, NOT_OPENED.error, NOT_OPENED.reason);
  return refuse(502, "media_unavailable", NO_FILE);
}
