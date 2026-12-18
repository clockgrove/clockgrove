import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { GameAnswer, GameEvent } from "@clockgrove/simulator";

// Local policy limits abandoned games because guests can start them without an account.
const MAX_GAMES = 1024;

interface RecordState {
  journal: GameEvent[];
  refusal: NonNullable<GameAnswer["refusal"]> | null;
  refusals: NonNullable<GameAnswer["refusal"]>[];
}

export function openGameStore(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, "games.sqlite"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS issuer (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS read_audit (
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      viewer TEXT NOT NULL, game_id TEXT, operation TEXT NOT NULL, decision TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS games (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS games_owner ON games(owner);
  `);
  db.prepare("INSERT OR IGNORE INTO issuer VALUES (1, ?)").run(
    randomBytes(32).toString("base64url"),
  );
  const key = db.prepare("SELECT key FROM issuer WHERE id = 1").get()?.key;
  if (typeof key !== "string") throw new Error("Missing guest issuer key");
  const load = db.prepare("SELECT state FROM games WHERE id = ? AND (owner = ? OR ? = 1)");
  const plays = db.prepare("SELECT 1 FROM games WHERE owner = ? LIMIT 1");
  const audit = db.prepare(
    "INSERT INTO read_audit(viewer,game_id,operation,decision) VALUES(?,?,?,?)",
  );
  const insert = db.prepare(`
    INSERT INTO games (id, owner, state)
    SELECT ?, ?, ? WHERE (SELECT count(*) FROM games) < ?
  `);
  const change = db.prepare("UPDATE games SET state = ? WHERE id = ? AND owner = ? AND state = ?");
  return {
    key,
    close: () => db.close(),
    plays: (viewer: string) => !!plays.get(viewer),
    audit(viewer: string, gameId: string | null, operation: string, decision: "allow" | "deny") {
      audit.run(viewer, gameId, operation, decision);
    },
    create(id: string, owner: string, journal: GameEvent[]) {
      return (
        insert.run(id, owner, JSON.stringify({ journal, refusal: null, refusals: [] }), MAX_GAMES)
          .changes === 1
      );
    },
    read(id: string, owner: string, inspect: boolean) {
      const prior = load.get(id, owner, Number(inspect))?.state;
      if (typeof prior !== "string") return undefined;
      const state: RecordState = JSON.parse(prior);
      return {
        ...state,
        save(journal: GameEvent[], refusal: GameAnswer["refusal"]) {
          // Also guard against a second server process playing the same game.
          const refusals = refusal ? [...state.refusals, refusal] : state.refusals;
          const next = JSON.stringify({ journal, refusal: refusal ?? null, refusals });
          return change.run(next, id, owner, prior).changes === 1 ? undefined : "game-changed";
        },
      };
    },
  };
}
