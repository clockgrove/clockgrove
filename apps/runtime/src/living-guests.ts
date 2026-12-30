import { base64url } from "jose";
import { now } from "./clock.js";
export type Town = { tenantId: string; worldId: string; timelineId: string; spaceId: string };
export interface GuestLedger {
  key: string;
  homes(): Town[];
  ended(digest: string): Promise<boolean>;
  end(digest: string, expires: number): Promise<void>;
}
export type GuestSql = (sql: string, ...values: (string | number)[]) => Record<string, unknown>[];

// One installation owns the signing key. A town stays discoverable for the lifetime of its worlds.
export function guestLedger(query: GuestSql): GuestLedger {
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
