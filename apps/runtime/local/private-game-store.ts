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
  // Node gives up at once on a file another process is writing; wait for it to finish instead.
  const db = new DatabaseSync(join(directory, "games.sqlite"), { timeout: 5_000 });
  // What is deleted is overwritten in the file too, so no erased words stay in its free pages.
  db.exec("PRAGMA secure_delete = ON");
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
  return { ...openStore(sql, now), close: () => db.close() };
}
