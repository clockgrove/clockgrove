import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { GameAnswer, GameEvent } from "@clockgrove/simulator";

// Local policy limits abandoned games because guests can start them without an account.
const MAX_GAMES = 1024;
// Issue 1537 measures inactivity in elapsed days from the player's latest request.
const DAY_MS = 24 * 60 * 60 * 1000;

interface RecordState {
  journal: GameEvent[];
  refusal: GameAnswer["refusal"] | null;
}

export function openGameStore(directory: string, now: () => number) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, "games.sqlite"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS issuer (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS games (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL,
      lifetime_ms INTEGER NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT;
  `);
  db.prepare("INSERT OR IGNORE INTO issuer VALUES (1, ?)").run(
    randomBytes(32).toString("base64url"),
  );
  const key = db.prepare("SELECT key FROM issuer WHERE id = 1").get()?.key;
  if (typeof key !== "string") throw new Error("Missing guest issuer key");
  const retire = db.prepare("DELETE FROM games WHERE expires_at <= ?");
  // Serialize retirement with both refresh and the capacity check across server processes.
  function access<T>(run: (time: number) => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const time = now();
      retire.run(time);
      const result = run(time);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const load = db.prepare(`
    UPDATE games SET expires_at = max(expires_at, ? + lifetime_ms)
    WHERE id = ? AND owner = ? RETURNING state
  `);
  const insert = db.prepare(`
    INSERT INTO games (id, owner, state, lifetime_ms, expires_at)
    SELECT ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM games) < ?
  `);
  const change = db.prepare("UPDATE games SET state = ? WHERE id = ? AND owner = ? AND state = ?");
  return {
    key,
    close: () => db.close(),
    create(id: string, owner: string, journal: GameEvent[], guest: boolean) {
      const lifetime = (guest ? 14 : 365) * DAY_MS;
      const state = JSON.stringify({ journal, refusal: null });
      return access(
        (time) => insert.run(id, owner, state, lifetime, time + lifetime, MAX_GAMES).changes === 1,
      );
    },
    read(id: string, owner: string) {
      const prior = access((time) => load.get(time, id, owner)?.state);
      if (typeof prior !== "string") return undefined;
      const state: RecordState = JSON.parse(prior);
      return {
        ...state,
        save(journal: GameEvent[], refusal: GameAnswer["refusal"]) {
          // Also guard against a second server process playing the same game.
          const next = JSON.stringify({ journal, refusal: refusal ?? null });
          return change.run(next, id, owner, prior).changes === 1 ? undefined : "game-changed";
        },
      };
    },
  };
}
