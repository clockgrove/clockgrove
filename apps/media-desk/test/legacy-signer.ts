// Test client for the separate deploy until it is retired.

import { importJWK, type JWK, jwtVerify, SignJWT } from "jose";
import {
  MAX_WORDS,
  type MediaFilters,
  type MediaKeep,
  type MediaKind,
  type MediaReceipt,
  validTimes,
  type WorldMode,
} from "../../runtime/src/media-desk.js";
import { now as wallClock } from "./clock.js";

const DESK = "clockgrove-media-desk";
const ALG = "EdDSA";
const UPLOAD_LIFETIME_S = 600;
const REQUEST_LIFETIME_S = 300;
// A receipt carries the words, base64url-encoded, beside a few short claims.
const MAX_RECEIPT_LENGTH = 4 * MAX_WORDS * 2;
const MAX_GONE_LENGTH = 4096;
const ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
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
