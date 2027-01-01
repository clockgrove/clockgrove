import { expect } from "vitest";
import { adminSql } from "./admin-sql.js";

/** Wait for the witness's write without adding inspection records to the audit trail. */
export async function waitForShove(environment: Parameters<typeof adminSql>[0], personaId: string) {
  await expect
    .poll(() =>
      adminSql(
        environment,
        `SELECT 1 FROM clockgrove.actor_beliefs WHERE actor_id='beacon.master'
      AND payload#>>'{proposition,relation}'='shoved'
      AND payload#>>'{deed,doer,personId}'='${personaId}' LIMIT 1`,
      ),
    )
    .toBe("1");
}
