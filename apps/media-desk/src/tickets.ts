// Tokens between a world and the media desk: the world signs intake, file, asset and erase requests with its Ed25519 key; the desk signs receipts and appeals with its own. Every token the
// world signs is accepted once only, except a media pass and a budget request, which make and
// keep nothing. No token is ever echoed in an error.

import type {
  ItemOrigin,
  MediaFilters,
  MediaKeep,
  MediaKind,
  TranscriptTimes,
  WorldMode,
} from "@clockgrove/media-factory/ports.js";
import { REFUSAL_CATEGORIES, type RefusalCategory } from "@clockgrove/media-factory/refusals.js";
import { errors, importJWK, type JWK, type JWTPayload, jwtVerify, SignJWT } from "jose";

const DESK = "clockgrove-media-desk";
const ALG = "EdDSA";
const INTAKE_TYPE = "media-intake+jwt";
const REQUEST_TYPES = {
  file: "media-file+jwt",
  erase: "media-erase+jwt",
  asset: "media-asset+jwt",
} as const;
const ANSWER_TYPE = "media-answer+jwt";
const PASS_TYPE = "media-pass+jwt";
const BUDGET_TYPE = "media-budget+jwt";
const COMPARE_TYPE = "media-compare+jwt";
const GONE_TYPE = "media-gone+jwt";
const RECEIPT_TYPE = "media-receipt+jwt";
const APPEAL_TYPE = "media-appeal+jwt";
const PASS_LIFETIME_S = 600;
const REQUEST_LIFETIME_S = 300;
// The world takes the receipt as soon as the sender returns; a week covers a dropped connection.
const RECEIPT_LIFETIME_S = 7 * 24 * 60 * 60;
// Time for a person to read the appeal.
const APPEAL_LIFETIME_S = 30 * 24 * 60 * 60;
const MAX_TOKEN_LENGTH = 4096;
const MAX_CLAIM_LENGTH = 256;

/** The world passing the desk one file its `sender` sent; it never leaves the world and the desk. */
export interface IntakeRequest {
  readonly world: string;
  readonly sender: string;
  readonly kind: MediaKind;
  readonly mode: WorldMode;
  /** Set by the world from its bringing rules; under `words` no file is ever kept. */
  readonly keep: MediaKeep;
  /** The world author's optional filters, from the pack's bringing rules; each off unless turned on. */
  readonly filters: MediaFilters;
  readonly jti: string;
  readonly exp: number;
}
export interface WorldRequest {
  readonly world: string;
  /** The player the world asks for: whoever opens the file, or whose item it erases. */
  readonly sender: string;
  readonly item: string;
  readonly jti: string;
  readonly exp: number;
}
/** The world asks, for its sender, what the desk answered a file it was passed. */
export interface AnswerRequest {
  readonly world: string;
  readonly sender: string;
  /** The intake request's `jti`. */
  readonly upload: string;
}
export interface AppealClaims {
  readonly world: string;
  readonly sender: string;
  readonly refusal: string;
  readonly category: RefusalCategory;
  readonly mode: WorldMode;
}
export class TicketError extends Error {}

/**
 * Remembers the id of each world-signed token until it expires. `claim` is atomic: it answers
 * true once only for an id, for every desk instance that shares the store and across restarts.
 */
export interface UsedTokens {
  claim(jti: string, expS: number, atMs: number): Promise<boolean>;
}

/** One process's memory: enough for a single desk; a durable shared store survives restarts. */
export function memoryUsedTokens(): UsedTokens {
  // jti → exp (s); entries leave once expired, so it holds only tokens live right now.
  const used = new Map<string, number>();
  return {
    async claim(jti, expS, atMs) {
      for (const [id, until] of used) if (until * 1000 <= atMs) used.delete(id);
      if (used.has(jti)) return false;
      used.set(jti, expS);
      return true;
    },
  };
}

/** A world's media pass: the world (`iss`), its holder (`sub`) and the kinds it allows. */
export interface MediaPass {
  readonly world: string;
  readonly holder: string;
  readonly media: readonly string[];
}

export interface TicketBook {
  verifyIntake(token: string): Promise<IntakeRequest>;
  verifyWorldRequest(token: string, purpose: keyof typeof REQUEST_TYPES): Promise<WorldRequest>;
  verifyAnswerRequest(token: string): Promise<AnswerRequest>;
  /**
   * The media kinds a world's Settings read allowed its sender. Reused for every picture while it
   * lives, so it is not accepted once only.
   */
  verifyPass(token: string): Promise<MediaPass>;
  /** The world asking whether the budget is spent; it learns one boolean, so it may come again. */
  verifyBudgetRequest(token: string): Promise<void>;
  /** The world asking which of its items the desk no longer keeps; accepted once only. */
  verifyCompareRequest(token: string, inventory?: boolean): Promise<string>;
  /** Tells the world, for the item's sender, that the desk no longer keeps the item. */
  signGone(gone: ItemOrigin & { readonly item: string }): Promise<string>;
  signReceipt(receipt: {
    readonly world: string;
    readonly sender: string;
    readonly item: string;
    readonly kind: MediaKind;
    readonly keep: MediaKeep;
    readonly words: string;
    readonly times?: TranscriptTimes;
  }): Promise<string>;
  signAppeal(appeal: AppealClaims): Promise<string>;
  verifyAppeal(token: string): Promise<AppealClaims>;
  /** Public JWK of the desk, for the world to verify receipts. */
  readonly deskPublicKey: JWK;
}

function exactKeys(payload: object, keys: readonly string[]): void {
  const present = Object.keys(payload);
  if (present.length !== keys.length || present.some((key) => !keys.includes(key)))
    throw new TicketError("unexpected claims");
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CLAIM_LENGTH)
    throw new TicketError(`invalid ${name}`);
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], name: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value))
    throw new TicketError(`invalid ${name}`);
  return value as T;
}

/** `{ violence, hate, words }`: two booleans, and the author's word list or null when it is off. */
function filtersClaim(value: unknown): MediaFilters {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new TicketError("invalid filters");
  const claim = value as Record<string, unknown>;
  exactKeys(claim, ["violence", "hate", "words"]);
  const { violence, hate, words } = claim;
  if (typeof violence !== "boolean" || typeof hate !== "boolean")
    throw new TicketError("invalid filters");
  if (words === null) return { violence, hate, words: null };
  if (!Array.isArray(words) || words.length === 0) throw new TicketError("invalid filters");
  return { violence, hate, words: words.map((word) => text(word, "filters")) };
}

/** Ed25519 public JWK of the world, private key of the desk (with x and d). */
export function createTicketBook(options: {
  readonly worldKey: JWK;
  readonly deskKey: JWK;
  readonly now?: () => number;
  readonly used?: UsedTokens;
}): TicketBook {
  const now = options.now ?? Date.now;
  const worldKey = importJWK(options.worldKey, ALG);
  const deskPrivate = importJWK(options.deskKey, ALG);
  const deskPublicKey: JWK = Object.freeze(
    Object.fromEntries(Object.entries(options.deskKey).filter(([name]) => name !== "d")),
  );
  const deskVerify = importJWK(deskPublicKey, ALG);
  const used = options.used ?? memoryUsedTokens();

  async function verify(
    token: string,
    key: Promise<unknown>,
    checks: { readonly typ: string; readonly issuer?: string; readonly at: number },
  ): Promise<JWTPayload> {
    if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH)
      throw new TicketError("invalid token");
    try {
      const { payload } = await jwtVerify(token, (await key) as CryptoKey, {
        algorithms: [ALG],
        typ: checks.typ,
        audience: DESK,
        ...(checks.issuer === undefined ? {} : { issuer: checks.issuer }),
        requiredClaims: ["iss", "sub", "exp", "iat", "jti"],
        clockTolerance: 0,
        currentDate: new Date(checks.at),
      });
      return payload;
    } catch (error) {
      if (error instanceof errors.JWTExpired) throw new TicketError("token expired");
      if (error instanceof errors.JOSEError || error instanceof TypeError)
        throw new TicketError("invalid token");
      throw error;
    }
  }

  function timing(
    payload: JWTPayload,
    at: number,
    lifetimeS: number,
  ): { jti: string; exp: number } {
    const { iat, exp } = payload;
    if (typeof iat !== "number" || typeof exp !== "number" || !Number.isInteger(exp))
      throw new TicketError("invalid times");
    if (iat * 1000 > at) throw new TicketError("issued in the future");
    if (exp - iat > lifetimeS) throw new TicketError("lifetime too long");
    return { jti: text(payload.jti, "jti"), exp };
  }

  async function useOnce(jti: string, exp: number, at: number): Promise<void> {
    if (!(await used.claim(jti, exp, at))) throw new TicketError("token already used");
  }

  async function verifyWorldSigned(
    token: string,
    typ: string,
    lifetimeS: number,
    keys: readonly string[],
  ): Promise<{ payload: JWTPayload; jti: string; exp: number; at: number }> {
    const at = now();
    const payload = await verify(token, worldKey, { typ, at });
    exactKeys(payload, keys);
    const { jti, exp } = timing(payload, at, lifetimeS);
    return { payload, jti, exp, at };
  }

  return {
    deskPublicKey,

    async verifyIntake(token) {
      const { payload, jti, exp, at } = await verifyWorldSigned(
        token,
        INTAKE_TYPE,
        REQUEST_LIFETIME_S,
        ["iss", "aud", "sub", "kind", "mode", "keep", "filters", "iat", "exp", "jti"],
      );
      const ticket: IntakeRequest = {
        world: text(payload.iss, "iss"),
        sender: text(payload.sub, "sub"),
        kind: oneOf(payload.kind, ["photo", "sound"], "kind"),
        mode: oneOf(payload.mode, ["invited", "open"], "mode"),
        keep: oneOf(payload.keep, ["file", "words"], "keep"),
        filters: filtersClaim(payload.filters),
        jti,
        exp,
      };
      await useOnce(jti, exp, at);
      return ticket;
    },

    async verifyWorldRequest(token, purpose) {
      const typ = REQUEST_TYPES[purpose];
      if (typ === undefined) throw new TicketError("invalid purpose");
      const { payload, jti, exp, at } = await verifyWorldSigned(token, typ, REQUEST_LIFETIME_S, [
        "iss",
        "aud",
        "sub",
        "item",
        "iat",
        "exp",
        "jti",
      ]);
      const request: WorldRequest = {
        world: text(payload.iss, "iss"),
        sender: text(payload.sub, "sub"),
        item: text(payload.item, "item"),
        jti,
        exp,
      };
      await useOnce(jti, exp, at);
      return request;
    },

    async verifyAnswerRequest(token) {
      const { payload, jti, exp, at } = await verifyWorldSigned(
        token,
        ANSWER_TYPE,
        REQUEST_LIFETIME_S,
        ["iss", "aud", "sub", "upload", "iat", "exp", "jti"],
      );
      const request: AnswerRequest = {
        world: text(payload.iss, "iss"),
        sender: text(payload.sub, "sub"),
        upload: text(payload.upload, "upload"),
      };
      await useOnce(jti, exp, at);
      return request;
    },

    async verifyPass(token) {
      const { payload } = await verifyWorldSigned(token, PASS_TYPE, PASS_LIFETIME_S, [
        "iss",
        "aud",
        "sub",
        "media",
        "iat",
        "exp",
        "jti",
      ]);
      return {
        world: text(payload.iss, "iss"),
        holder: text(payload.sub, "sub"),
        media: text(payload.media, "media").split(" "),
      };
    },

    async verifyBudgetRequest(token) {
      await verifyWorldSigned(token, BUDGET_TYPE, REQUEST_LIFETIME_S, [
        "iss",
        "aud",
        "sub",
        "iat",
        "exp",
        "jti",
      ]);
    },

    async verifyCompareRequest(token, inventory = false) {
      const { payload, jti, exp, at } = await verifyWorldSigned(
        token,
        inventory ? "media-inventory+jwt" : COMPARE_TYPE,
        REQUEST_LIFETIME_S,
        ["iss", "aud", "sub", "iat", "exp", "jti"],
      );
      await useOnce(jti, exp, at);
      return text(payload.iss, "iss");
    },

    async signGone({ world, sender, item }) {
      const iat = Math.floor(now() / 1000);
      return new SignJWT({ item })
        .setProtectedHeader({ alg: ALG, typ: GONE_TYPE })
        .setIssuer(DESK)
        .setAudience(world)
        .setSubject(sender)
        .setIssuedAt(iat)
        .setJti(crypto.randomUUID())
        .setExpirationTime(iat + REQUEST_LIFETIME_S)
        .sign(await deskPrivate);
    },

    async signReceipt(receipt) {
      const iat = Math.floor(now() / 1000);
      return new SignJWT({
        item: receipt.item,
        kind: receipt.kind,
        keep: receipt.keep,
        words: receipt.words,
        ...(receipt.times && { times: receipt.times }),
      })
        .setProtectedHeader({ alg: ALG, typ: RECEIPT_TYPE })
        .setIssuer(DESK)
        .setAudience(receipt.world)
        .setSubject(receipt.sender)
        .setIssuedAt(iat)
        .setExpirationTime(iat + RECEIPT_LIFETIME_S)
        .sign(await deskPrivate);
    },

    async signAppeal(appeal) {
      const iat = Math.floor(now() / 1000);
      return new SignJWT({
        world: appeal.world,
        refusal: appeal.refusal,
        category: appeal.category,
        mode: appeal.mode,
      })
        .setProtectedHeader({ alg: ALG, typ: APPEAL_TYPE })
        .setIssuer(DESK)
        .setAudience(DESK)
        .setSubject(appeal.sender)
        .setIssuedAt(iat)
        .setJti(crypto.randomUUID())
        .setExpirationTime(iat + APPEAL_LIFETIME_S)
        .sign(await deskPrivate);
    },

    async verifyAppeal(token) {
      const at = now();
      const payload = await verify(token, deskVerify, { typ: APPEAL_TYPE, issuer: DESK, at });
      exactKeys(payload, [
        "iss",
        "aud",
        "sub",
        "world",
        "refusal",
        "category",
        "mode",
        "iat",
        "exp",
        "jti",
      ]);
      timing(payload, at, APPEAL_LIFETIME_S);
      return {
        world: text(payload.world, "world"),
        sender: text(payload.sub, "sub"),
        refusal: text(payload.refusal, "refusal"),
        category: oneOf(payload.category, REFUSAL_CATEGORIES, "category"),
        mode: oneOf(payload.mode, ["invited", "open"], "mode"),
      };
    },
  };
}
