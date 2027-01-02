import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { VisitorSql } from "../src/guest-actions.js";
import { openGuestActions } from "../src/guest-actions.js";
import { openGuestIssuer } from "../src/guest-shared.js";
import { guestLedger, recordHome } from "../src/living-guests.js";
import { type VisitorBindings, visitorRequests } from "../src/visitor-requests.js";

export function localGuests(
  directory: string,
  now: () => number,
  options: Omit<Parameters<typeof openGuestIssuer>[0], "ledger" | "now" | "environment" | "guest"> &
    VisitorBindings,
) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, "visitors.sqlite"), { timeout: 5000 });
  db.exec("PRAGMA secure_delete = ON");
  const sql = visitorSql(db);
  const { query } = sql;
  db.exec(`CREATE TABLE IF NOT EXISTS private_generation (
    id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT NOT NULL
  );
  INSERT OR IGNORE INTO private_generation VALUES (1, hex(randomblob(16)))`);
  const ledger = {
    ...guestLedger(query, openGuestActions(sql, now)),
    privateGeneration: String(query("SELECT generation FROM private_generation")[0]!.generation),
  };
  recordHome(query, { ...options.scope, spaceId: options.spaces[0]! });
  const authority = openGuestIssuer({
    now,
    ...options,
    ledger,
    guest: { issuer: "urn:clockgrove:private-games", audience: "clockgrove-local" },
    environment: "local",
  });
  return {
    ledger,
    fetch: visitorRequests(sql, now, authority, options, ledger, options.policy).fetch,
    close: () => db.close(),
  };
}

export function visitorSql(db: DatabaseSync): VisitorSql {
  return {
    exec: (text) => db.exec(text),
    query: (text, ...args) => db.prepare(text).all(...args) as ReturnType<VisitorSql["query"]>,
    transaction(run) {
      // IMMEDIATE takes the write lock first, so concurrent processes serialize.
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = run();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
