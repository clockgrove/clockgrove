import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import {
  type GameSql,
  openGameStore as openStore,
  type SqlValue,
} from "../src/private-game-store.js";

/** The private-game store in `directory/games.sqlite`, shared by every local server process. */
export function openGameStore(directory: string, now: () => number) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, "games.sqlite"));
  const statements = new Map<string, StatementSync>();
  const sql: GameSql = {
    exec: (text) => db.exec(text),
    query(text, ...params) {
      let statement = statements.get(text);
      if (!statement) statements.set(text, (statement = db.prepare(text)));
      return statement.all(...params) as Record<string, SqlValue>[];
    },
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
  const store = openStore(sql, now);
  // Only enabled games have a row. Copies and existing saves start with assists off.
  db.exec(`
    CREATE TABLE IF NOT EXISTS game_assists (
      game_id TEXT PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE
    ) STRICT
  `);
  return {
    ...store,
    // Called inside play's transaction, alongside the call log and game update.
    assists(id: string) {
      return sql.query("SELECT 1 FROM game_assists WHERE game_id = ?", id).length > 0;
    },
    setAssists(id: string, enabled: boolean) {
      sql.query(
        enabled
          ? "INSERT OR IGNORE INTO game_assists VALUES (?)"
          : "DELETE FROM game_assists WHERE game_id = ?",
        id,
      );
    },
    close: () => db.close(),
  };
}
