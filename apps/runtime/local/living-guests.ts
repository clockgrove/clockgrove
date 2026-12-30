import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openGuestIssuer } from "../src/guest-shared.js";
import { type GuestSql, guestLedger, recordHome } from "../src/living-guests.js";

export function localGuests(
  directory: string,
  options: Omit<Parameters<typeof openGuestIssuer>[0], "ledger" | "environment" | "guest">,
) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Use the same busy timeout as the other local SQLite writers.
  const db = new DatabaseSync(join(directory, "visitors.sqlite"), { timeout: 5000 });
  const query: GuestSql = (sql, ...args) => db.prepare(sql).all(...args);
  const ledger = guestLedger(query);
  recordHome(query, { ...options.scope, spaceId: options.spaces[0]! });
  const authority = openGuestIssuer({
    ...options,
    ledger,
    guest: { issuer: "urn:clockgrove:private-games", audience: "clockgrove-local" },
    environment: "local",
  });
  return { ledger, fetch: authority.bind().fetch, close: () => db.close() };
}
