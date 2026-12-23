// The world's side of the optional media desk (issue 1926; docs/protocols/media-desk.md). The world
// signs upload tickets, link requests and erase requests with its Ed25519 key, accepts only a
// receipt the desk signed for this world and this sender, and keeps the item's id, kind and words.
// It never holds, fetches or serves the file itself.
import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  type BringingView,
  ContractDecodeError,
  decodeBrowserScope,
  exactKeys,
  literal,
  literalVersion,
  record,
  string,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
import { decodeJwt, importJWK, type JWK, jwtVerify, SignJWT } from "jose";
import { now as wallClock } from "./clock.js";
import type { RuntimeScope } from "./types.js";

const DESK = "clockgrove-media-desk";
const ALG = "EdDSA";
const UPLOAD_LIFETIME_S = 600;
const REQUEST_LIFETIME_S = 300;
// Decision: 10 MiB of AAC at 24 kbps is under an hour, and an hour of speech is under 10,000 words.
export const MAX_WORDS = 65_536;
// A receipt carries the words, base64url-encoded, beside a few short claims.
const MAX_RECEIPT_LENGTH = 4 * MAX_WORDS * 2;
// The desk's item ids are crypto.randomUUID values.
const ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
// The desk answers an erase within its own deadline; the world gives up a little after.
const ERASE_TIMEOUT_MS = 30_000;

export type MediaKind = "photo" | "sound";
export type WorldMode = "invited" | "open";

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
  const bytes = new TextEncoder().encode(`${world.tenantId}\0${world.worldId}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `${origin}#world-${[...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Signs what the world asks of the desk and checks what the desk hands back. */
export interface MediaDeskSigner {
  ticket(world: MediaWorld, sender: string, kind: MediaKind, mode: WorldMode): Promise<string>;
  request(
    world: MediaWorld,
    purpose: "link" | "erase",
    sender: string,
    item: string,
  ): Promise<string>;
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
    claims: Record<string, string>,
    sender: string,
    lifetimeS: number,
  ) => {
    const iat = Math.floor(now() / 1000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: ALG, typ })
      .setIssuer(await worldIssuer(origin, world))
      .setAudience(DESK)
      .setSubject(sender)
      .setIssuedAt(iat)
      .setExpirationTime(iat + lifetimeS)
      .setJti(crypto.randomUUID())
      .sign(await worldKey);
  };
  return {
    ticket: (world, sender, kind, mode) =>
      sign(world, "media-ticket+jwt", { kind, mode }, sender, UPLOAD_LIFETIME_S),
    request: (world, purpose, sender, item) =>
      sign(world, `media-${purpose}+jwt`, { item }, sender, REQUEST_LIFETIME_S),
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
      const { item, kind, words } = payload;
      const names = Object.keys(payload).sort().join();
      if (
        names !== "aud,exp,iat,iss,item,kind,sub,words" ||
        typeof item !== "string" ||
        !ITEM_ID.test(item) ||
        (kind !== "photo" && kind !== "sound") ||
        typeof words !== "string" ||
        words.length === 0 ||
        words.length > MAX_WORDS
      )
        throw new MediaReceiptRefusedError("unexpected claims");
      return { item, kind, words };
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
  /** Keeps a receipt's item unless the world has it already, and answers its state. */
  keep(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    receipt: MediaReceipt,
  ): Promise<MediaItemState>;
  /** The caller's item. */
  find(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    item: string,
  ): Promise<MediaItem | undefined>;
  /**
   * Records that the desk erased an item's file: `words` keeps the words of a `kept` item and
   * nothing else, `erased` replaces whatever the world had with the marker.
   */
  settle(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    item: MediaReceipt,
    state: "words" | "erased",
  ): Promise<void>;
}

/** The items in the world's PostgreSQL; the table's policy shows each sender only their own. */
export class PostgreSqlMediaItems implements MediaItems {
  constructor(private readonly client: PostgreSqlClient) {}

  async keep(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    receipt: MediaReceipt,
  ): Promise<MediaItemState> {
    return withClientTransaction(this.client, { authorization }, async () => {
      await this.client.query(
        `INSERT INTO clockgrove.media_desk_items
           (tenant_id,world_id,item_id,principal_id,kind,words,state)
         VALUES ($1,$2,$3,$4,$5,$6,'kept') ON CONFLICT DO NOTHING`,
        [
          scope.tenantId,
          scope.worldId,
          receipt.item,
          authorization.principalId,
          receipt.kind,
          receipt.words,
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
    return row && { item, kind: row.kind, words: row.words ?? "", state: row.state };
  }

  // The runtime role can't change a row, so each is a delete and an insert in one transaction.
  async settle(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    item: MediaReceipt,
    state: "words" | "erased",
  ): Promise<void> {
    const key = [scope.tenantId, scope.worldId, item.item];
    await withClientTransaction(this.client, { authorization }, async () => {
      const { rows } = await this.client.query(
        `DELETE FROM clockgrove.media_desk_items WHERE tenant_id=$1 AND world_id=$2 AND item_id=$3
           AND ($4 = 'erased' OR state = 'kept') RETURNING 1`,
        [...key, state],
      );
      if (state === "words" && rows.length === 0) return;
      await this.client.query(
        `INSERT INTO clockgrove.media_desk_items
           (tenant_id,world_id,item_id,principal_id,kind,words,state) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          ...key,
          authorization.principalId,
          item.kind,
          state === "words" ? item.words : null,
          state,
        ],
      );
      if (state === "erased")
        await this.client.query(
          `DELETE FROM clockgrove.media_desk_items WHERE tenant_id=$1 AND world_id=$2
             AND state = 'erased' AND recorded_at < statement_timestamp() - make_interval(days => $3)`,
          [scope.tenantId, scope.worldId, ERASED_MARKER_DAYS],
        );
    });
  }
}

/** The world's media desk: its signer, its store of items and the desk's erase route. */
export interface MediaDeskPort {
  readonly url: string;
  readonly signer: MediaDeskSigner;
  /** `open` when the world's space is open to strangers, else `invited`. */
  mode(scope: RuntimeScope, context: TrustedExecutionContext): Promise<WorldMode>;
  /** The pack's bringing rules as the deployment's cap lowers them; undefined, none. */
  bringing(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
  ): Promise<BringingView | undefined>;
  items<T>(operation: (items: MediaItems) => Promise<T>): Promise<T>;
  readonly fetch: typeof fetch;
}

export type MediaRoute = "ticket" | "receipt" | "link" | "erase";
export const MEDIA_ROUTES: Readonly<Record<string, MediaRoute>> = {
  "/v1/runtime/media/ticket": "ticket",
  "/v1/runtime/media/receipt": "receipt",
  "/v1/runtime/media/link": "link",
  "/v1/runtime/media/erase": "erase",
};

export interface MediaRequest {
  readonly scope: RuntimeScope;
  readonly kind?: MediaKind;
  readonly receipt?: string;
  readonly item?: string;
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

const scopeKeys = ["version", "tenantId", "worldId", "timelineId", "spaceId"];
const routeKeys: Record<MediaRoute, string> = {
  ticket: "kind",
  receipt: "receipt",
  link: "item",
  erase: "item",
};

export function decodeMediaRequest(route: MediaRoute, value: unknown): MediaRequest {
  const v = record(value, "media");
  // An erase names its item, or the receipt that proves the item the sender's, for one the
  // world never kept.
  const field = route === "erase" && "receipt" in v ? "receipt" : routeKeys[route];
  exactKeys(v, [...scopeKeys, field], [], "media");
  literalVersion(v.version, 1, "media.version");
  const scope = decodeBrowserScope({
    tenantId: v.tenantId,
    worldId: v.worldId,
    timelineId: v.timelineId,
    spaceId: v.spaceId,
  }) as RuntimeScope;
  if (route === "ticket") return { scope, kind: literal(v.kind, ["photo", "sound"], "media.kind") };
  const text = string(v[field], `media.${field}`);
  if (field === "receipt") return { scope, receipt: text };
  if (!ITEM_ID.test(text)) throw new ContractDecodeError("media.item", "expected a desk item id");
  return { scope, item: text };
}

export interface MediaAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

const refused = (status: number, error: string): MediaAnswer => ({ status, body: { error } });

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
async function deskErase(
  port: MediaDeskPort,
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
  if (route === "ticket") {
    const kind = input.kind as MediaKind;
    // Only a kind the world's bringing rules let members bring gets a ticket.
    if (bringable(await port.bringing(scope, context), kind) === undefined)
      return refused(403, "media_not_allowed");
    const mode = await port.mode(scope, context);
    const ticket = await port.signer.ticket(scope, sender, kind, mode);
    return {
      status: 200,
      body: { ticket, mode, deskUrl: `${port.url}/intake`, expiresInS: UPLOAD_LIFETIME_S },
    };
  }
  if (route === "receipt") {
    const receipt = await checkedReceipt(port, scope, input.receipt as string, sender);
    if (receipt === undefined) return refused(422, "media_receipt_refused");
    // The insert and the erased marker share the item's key, so an erased item never comes back.
    let state = await port.items((store) => store.keep(authorization, scope, receipt));
    if (state === "erased") return refused(410, "media_item_erased");
    // The rules as they are now decide what stays: under `words` the desk erases the file and the
    // world keeps the words; with no rule for the kind, nothing stays.
    const keeps = bringable(await port.bringing(scope, context), receipt.kind);
    if (state === "kept" && keeps !== "file") {
      if (!(await deskErase(port, scope, sender, receipt.item)))
        return refused(502, "media_desk_unreachable");
      state = keeps === "words" ? "words" : "erased";
      await port.items((store) => store.settle(authorization, scope, receipt, keeps ?? "erased"));
      if (state === "erased") return refused(403, "media_not_allowed");
    }
    return { status: 200, body: { ...receipt, kept: state === "kept" ? "file" : "words" } };
  }
  if (route === "link") {
    const item = input.item as string;
    const kept = await port.items((store) => store.find(authorization, scope, item));
    if (kept?.state !== "kept") return refused(404, "media_item_not_found");
    return {
      status: 200,
      body: {
        request: await port.signer.request(scope, "link", sender, item),
        deskUrl: `${port.url}/links`,
        expiresInS: REQUEST_LIFETIME_S,
      },
    };
  }
  // An erase names a kept item, or brings the desk's receipt, of any age, for one the world never
  // kept: a sender who lost the race to register it can still have it erased.
  let target: MediaReceipt | undefined;
  if (input.receipt !== undefined) {
    target = await checkedReceipt(port, scope, input.receipt, sender, true);
    if (target === undefined) return refused(422, "media_receipt_refused");
  } else {
    const found = await port.items((store) =>
      store.find(authorization, scope, input.item as string),
    );
    if (found === undefined || found.state === "erased")
      return refused(404, "media_item_not_found");
    target = found;
  }
  // The world forgets the item only once the desk confirms, so it never forgets an item the desk
  // still keeps; the marker it leaves refuses the item's receipt from then on.
  if (!(await deskErase(port, scope, sender, target.item)))
    return refused(502, "media_desk_unreachable");
  await port.items((store) => store.settle(authorization, scope, target, "erased"));
  return { status: 200, body: { erased: true } };
}
