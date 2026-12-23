import { DatabaseSync } from "node:sqlite";

/** A Durable Object's SQL storage and alarm over node:sqlite, as `PrivateGameHost` uses them. */
export function objectStorage() {
  const db = new DatabaseSync(":memory:");
  let alarm: number | null = null;
  return {
    db,
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const many = query.split(";").filter((part) => part.trim()).length > 1;
        if (many) db.exec(query);
        const rows = many ? [] : db.prepare(query).all(...(bindings as never[]));
        return { toArray: () => rows as Record<string, unknown>[] };
      },
    },
    transactionSync<T>(run: () => T): T {
      db.exec("BEGIN");
      try {
        const result = run();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    getAlarm: async () => alarm,
    setAlarm: async (time: number) => {
      alarm = time;
    },
  };
}
