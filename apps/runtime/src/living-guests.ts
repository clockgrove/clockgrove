import { decodeCanonicalNode } from "@clockgrove/contracts";
import { base64url } from "jose";
import { now } from "./clock.js";
import type { GuestActions } from "./guest-actions.js";
import type { RequestAdmissionEnvironment } from "./request-admission.js";
export type Town = { tenantId: string; worldId: string; timelineId: string; spaceId: string };
export interface GuestLedger {
  guestAction(
    ...args: Parameters<GuestActions["guestAction"]>
  ): Promise<ReturnType<GuestActions["guestAction"]>>;
  retireActions(digests: string[]): Promise<void>;
  key: string;
  /** Local saves invalidate private credentials independently of the town signing key. */
  readonly privateGeneration?: string;
  homes(): Town[];
  ended(digest: string): Promise<boolean>;
  end(digest: string, expires: number): Promise<void>;
}
export type GuestSql = (sql: string, ...values: (string | number)[]) => Record<string, unknown>[];

// One installation owns the signing key. A town stays discoverable for the lifetime of its worlds.
export function guestLedger(query: GuestSql, actions: GuestActions): GuestLedger {
  query(
    "CREATE TABLE IF NOT EXISTS signing (id INTEGER PRIMARY KEY CHECK(id=1), secret TEXT NOT NULL)",
  );
  query("CREATE TABLE IF NOT EXISTS homes (world TEXT PRIMARY KEY, scope TEXT NOT NULL)");
  query("CREATE TABLE IF NOT EXISTS revoked (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
  query("CREATE INDEX IF NOT EXISTS revoked_expiry ON revoked(expires)");
  query(
    "INSERT OR IGNORE INTO signing VALUES(1,?)",
    base64url.encode(crypto.getRandomValues(new Uint8Array(32))),
  );
  const key = query("SELECT secret FROM signing WHERE id=1")[0]?.secret;
  if (typeof key !== "string") throw new Error("Missing guest signing key");
  return {
    key,
    async guestAction(...args) {
      return actions.guestAction(...args);
    },
    async retireActions(digests) {
      actions.retireActions(digests);
    },
    homes: () =>
      query("SELECT scope FROM homes").map((row) => JSON.parse(String(row.scope)) as Town),
    async ended(digest) {
      return query("SELECT 1 FROM revoked WHERE digest=?", digest).length > 0;
    },
    async end(digest, expires) {
      query("DELETE FROM revoked WHERE expires<=?", now());
      query("INSERT OR IGNORE INTO revoked VALUES(?,?)", digest, expires);
    },
  };
}
export function recordHome(query: GuestSql, scope: Town) {
  query("INSERT OR IGNORE INTO homes VALUES(?,?)", scope.worldId, JSON.stringify(scope));
}
export async function tokenDigest(token: string) {
  const bytes = new TextEncoder().encode(token.slice(0, token.lastIndexOf(".")));
  return base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

/**
 * Where `scripts/ci/deploy.mjs` publishes a definition in `ASSETS_BUCKET`: by its sha256, so each
 * Worker version reads the one its own `PRIVATE_GAME_DEFINITION` names, and a rollback to an earlier
 * version restores that version's game with it.
 */
export const privateGameDefinitionKey = (digest: string) => `private-games/${digest}.json`;
export const DIGEST_HEADER = "clockgrove-private-game-digest";

export interface PrivateGameBucket {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
}

export interface GuestEnvironment extends RequestAdmissionEnvironment {
  readonly RUNTIME_ORIGIN?: string;
  readonly ASSETS_BUCKET?: PrivateGameBucket;
  /** The digest of the definition this Worker version serves; unset, it serves none. */
  readonly PRIVATE_GAME_DEFINITION?: string;
  readonly TRUSTED_ISSUERS?: string;
  readonly TRUSTED_ISSUER_KEYS?: string;
  readonly PROVIDER_ENVIRONMENT?: string;
  readonly CLIENT_ORIGINS?: string;
}

const json = (value: unknown, status: number) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });

async function sha256Hex(bytes: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function readGuestDefinition<Definition>(
  env: GuestEnvironment,
  digest: string,
): Promise<Definition | Response> {
  const origin = env.RUNTIME_ORIGIN;
  const object = await env.ASSETS_BUCKET?.get(privateGameDefinitionKey(digest));
  if (!origin || !object) return json({ error: "private-games-not-served" }, 404);
  const bytes = await object.arrayBuffer();
  if ((await sha256Hex(bytes)) !== digest)
    return json({ error: "private-game-definition-mismatch" }, 503);
  const definition = decodeCanonicalNode(JSON.parse(new TextDecoder().decode(bytes))) as Definition;

  return definition;
}
