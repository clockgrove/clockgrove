// The world's side of the optional media desk (issue 1926; docs/protocols/media-desk.md). The world
// signs upload tickets, link requests and erase requests with its Ed25519 key, accepts only a
// receipt the desk signed for this world and this sender, and keeps the item's id, kind and words.
// It never holds, fetches or serves the file itself.
import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import {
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
import { importJWK, type JWK, jwtVerify, SignJWT } from "jose";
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

/** Signs what the world asks of the desk and checks what the desk hands back. */
export interface MediaDeskSigner {
  ticket(sender: string, kind: MediaKind, mode: WorldMode): Promise<string>;
  request(purpose: "link" | "erase", sender: string, item: string): Promise<string>;
  receipt(token: string, sender: string): Promise<MediaReceipt>;
}

/** `issuer` is the world's runtime origin: the `iss` of what it signs and the `aud` it requires. */
export function mediaDeskSigner(
  config: MediaDeskConfig,
  issuer: string,
  now: () => number = wallClock,
): MediaDeskSigner {
  const worldKey = importJWK(config.worldKey, ALG);
  const deskKey = importJWK(config.deskKey, ALG);
  const sign = async (
    typ: string,
    claims: Record<string, string>,
    sender: string,
    lifetimeS: number,
  ) => {
    const iat = Math.floor(now() / 1000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: ALG, typ })
      .setIssuer(issuer)
      .setAudience(DESK)
      .setSubject(sender)
      .setIssuedAt(iat)
      .setExpirationTime(iat + lifetimeS)
      .setJti(crypto.randomUUID())
      .sign(await worldKey);
  };
  return {
    ticket: (sender, kind, mode) =>
      sign("media-ticket+jwt", { kind, mode }, sender, UPLOAD_LIFETIME_S),
    request: (purpose, sender, item) =>
      sign(`media-${purpose}+jwt`, { item }, sender, REQUEST_LIFETIME_S),
    async receipt(token, sender) {
      if (token.length > MAX_RECEIPT_LENGTH) throw new MediaReceiptRefusedError("too long");
      let payload: Record<string, unknown>;
      try {
        ({ payload } = await jwtVerify(token, await deskKey, {
          algorithms: [ALG],
          typ: "media-receipt+jwt",
          issuer: DESK,
          audience: issuer,
          subject: sender,
          requiredClaims: ["iat", "exp"],
          currentDate: new Date(now()),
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

/** What the world keeps of a sender's items: id, kind and words, never the file. */
export class PostgreSqlMediaItems {
  constructor(private readonly client: PostgreSqlClient) {}

  async keep(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    receipt: MediaReceipt,
  ): Promise<void> {
    await withClientTransaction(this.client, { authorization }, () =>
      this.client.query(
        `INSERT INTO clockgrove.media_desk_items(tenant_id,world_id,item_id,principal_id,kind,words)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [
          scope.tenantId,
          scope.worldId,
          receipt.item,
          authorization.principalId,
          receipt.kind,
          receipt.words,
        ],
      ),
    );
  }

  /** Whether the caller keeps the item; the table's policy shows each sender only their own. */
  async has(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    item: string,
  ): Promise<boolean> {
    const { rows } = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      () =>
        this.client.query(
          "SELECT 1 FROM clockgrove.media_desk_items WHERE tenant_id=$1 AND world_id=$2 AND item_id=$3",
          [scope.tenantId, scope.worldId, item],
        ),
    );
    return rows.length === 1;
  }

  async forget(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    item: string,
  ): Promise<void> {
    await withClientTransaction(this.client, { authorization }, () =>
      this.client.query(
        "DELETE FROM clockgrove.media_desk_items WHERE tenant_id=$1 AND world_id=$2 AND item_id=$3",
        [scope.tenantId, scope.worldId, item],
      ),
    );
  }
}

/** The world's media desk: its signer, its store of items and the desk's erase route. */
export interface MediaDeskPort {
  readonly url: string;
  readonly signer: MediaDeskSigner;
  /** `open` when the world's space is open to strangers, else `invited`. */
  mode(scope: RuntimeScope, context: TrustedExecutionContext): Promise<WorldMode>;
  items<T>(operation: (items: PostgreSqlMediaItems) => Promise<T>): Promise<T>;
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

const scopeKeys = ["version", "tenantId", "worldId", "timelineId", "spaceId"];
const routeKeys: Record<MediaRoute, string> = {
  ticket: "kind",
  receipt: "receipt",
  link: "item",
  erase: "item",
};

export function decodeMediaRequest(route: MediaRoute, value: unknown): MediaRequest {
  const v = record(value, "media");
  const field = routeKeys[route];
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
  if (route === "receipt") return { scope, receipt: text };
  if (!ITEM_ID.test(text)) throw new ContractDecodeError("media.item", "expected a desk item id");
  return { scope, item: text };
}

export interface MediaAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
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
    const mode = await port.mode(scope, context);
    const ticket = await port.signer.ticket(sender, input.kind as MediaKind, mode);
    return {
      status: 200,
      body: { ticket, mode, deskUrl: `${port.url}/intake`, expiresInS: UPLOAD_LIFETIME_S },
    };
  }
  if (route === "receipt") {
    let receipt: MediaReceipt;
    try {
      receipt = await port.signer.receipt(input.receipt as string, sender);
    } catch (error) {
      if (error instanceof MediaReceiptRefusedError)
        return { status: 422, body: { error: "media_receipt_refused" } };
      throw error;
    }
    await port.items((items) => items.keep(authorization, scope, receipt));
    return { status: 200, body: { ...receipt } };
  }
  const item = input.item as string;
  if (!(await port.items((items) => items.has(authorization, scope, item))))
    return { status: 404, body: { error: "media_item_not_found" } };
  const request = await port.signer.request(route, sender, item);
  if (route === "link")
    return {
      status: 200,
      body: { request, deskUrl: `${port.url}/links`, expiresInS: REQUEST_LIFETIME_S },
    };
  // The world sends the erase itself and forgets the item only once the desk confirms, so it never
  // forgets an item the desk still keeps.
  let erased = false;
  try {
    const answer = await port.fetch(`${port.url}/erase`, {
      method: "POST",
      headers: { authorization: `Bearer ${request}` },
      signal: AbortSignal.timeout(ERASE_TIMEOUT_MS),
    });
    erased =
      answer.status === 200 && ((await answer.json()) as { erased?: unknown }).erased === true;
  } catch {
    erased = false;
  }
  if (!erased) return { status: 502, body: { error: "media_desk_unreachable" } };
  await port.items((items) => items.forget(authorization, scope, item));
  return { status: 200, body: { erased: true } };
}
