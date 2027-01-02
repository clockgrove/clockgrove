import { expect } from "vitest";
import { connect } from "./world-fixture.js";

/** Stop inside talk_begin at the same insert that used to cross the wire. */
export async function holdTalkInsert(
  environment: Readonly<Record<string, string>>,
  sql: (statement: string) => Promise<string>,
  table: "artifact_references" | "conversation_turn_fibers",
) {
  await sql(`CREATE FUNCTION clockgrove.pause_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock_shared(hashtext('test:pause-insert')); RETURN NEW; END $$;
    CREATE TRIGGER pause_insert BEFORE INSERT ON clockgrove.${table}
      FOR EACH ROW EXECUTE FUNCTION clockgrove.pause_insert()`);
  const blocker = connect(environment);
  await blocker.query("SELECT pg_advisory_lock(hashtext('test:pause-insert'))");
  return {
    async waiting() {
      const query = `SELECT pid FROM pg_locks WHERE locktype='advisory' AND NOT granted
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND mode='ShareLock' AND objid=hashtext('test:pause-insert')::oid`;
      await expect.poll(() => sql(query)).not.toBe("");
      return Number(await sql(query));
    },
    async release() {
      await blocker.close();
    },
  };
}
