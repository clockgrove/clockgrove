import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { GameAnswer, GameEvent } from "@clockgrove/simulator";

// Local play: four times the active turn limit for controls and awards. Bound abandoned
// guest sessions too, since the local world issues credentials without an account.
const MAX_EVENTS = 1024;
const MAX_GAMES = 1024;

interface RecordState {
  journal: GameEvent[];
  refusal: GameAnswer["refusal"] | null;
}

export function openGameStore(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, "games.sqlite"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS issuer (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS games (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL
    ) STRICT;
  `);
  db.prepare("INSERT OR IGNORE INTO issuer VALUES (1, ?)").run(
    randomBytes(32).toString("base64url"),
  );
  const key = db.prepare("SELECT key FROM issuer WHERE id = 1").get()?.key;
  if (typeof key !== "string") throw new Error("Missing guest issuer key");
  const load = db.prepare("SELECT state FROM games WHERE id = ? AND owner = ?");
  const insert = db.prepare(`
    INSERT INTO games (id, owner, state)
    SELECT ?, ?, ? WHERE (SELECT count(*) FROM games) < ?
  `);
  const change = db.prepare("UPDATE games SET state = ? WHERE id = ? AND owner = ? AND state = ?");
  return {
    key,
    close: () => db.close(),
    create(id: string, owner: string, journal: GameEvent[]) {
      return (
        insert.run(id, owner, JSON.stringify({ journal, refusal: null }), MAX_GAMES).changes === 1
      );
    },
    read(id: string, owner: string) {
      const prior = load.get(id, owner)?.state;
      if (typeof prior !== "string") return undefined;
      const state: RecordState = JSON.parse(prior);
      return {
        ...state,
        save(journal: GameEvent[], refusal: GameAnswer["refusal"]) {
          if (journal.length > MAX_EVENTS) return "game-full";
          // Also guard against a second server process playing the same game.
          const next = JSON.stringify({ journal, refusal: refusal ?? null });
          return change.run(next, id, owner, prior).changes === 1 ? undefined : "game-changed";
        },
      };
    },
  };
}
