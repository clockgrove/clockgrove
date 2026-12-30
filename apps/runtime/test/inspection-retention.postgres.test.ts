// test-tier: 1
// test-seconds: 2
// test-claim: Both inspection logs survive until 90 days after world deletion and unattended cleanup ages unscoped reads separately.
// test-reason: Exercises PostgreSQL world deletion, triggers and runtime maintenance.
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { type DatabaseFixture, truthOf } from "./world-fixture.js";

it("expires inspections from world deletion or unscoped access, outside reads", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const sql = truthOf(fixture);
    const sweep = () => sql("SET ROLE clockgrove_runtime; SELECT clockgrove.expire_inspections()");
    const count = () =>
      sql(`SELECT
      (SELECT count(*) FROM clockgrove.inspection_outcomes WHERE world_id IS NULL),
      (SELECT count(*) FROM clockgrove.inspection_outcomes WHERE tenant_id='a'),
      (SELECT count(*) FROM clockgrove.inspector_accesses WHERE tenant_id='a'),
      (SELECT count(*) FROM clockgrove.inspection_outcomes WHERE tenant_id='b')`);
    await sql(`INSERT INTO clockgrove.tenants VALUES ('a','A'),('b','B');
      INSERT INTO clockgrove.worlds (tenant_id,world_id) VALUES ('a','town'),('b','town');
      SELECT clockgrove.record_inspection_outcome('viewer',tenant_id,'town',NULL,NULL,'journal',
        code,'{}','{}',NULL,false,'[]') FROM clockgrove.worlds CROSS JOIN (VALUES (200),(403)) v(code);
      UPDATE clockgrove.inspection_outcomes SET accessed_at = now() - interval '10 years';
      INSERT INTO clockgrove.inspector_accesses
        (tenant_id,principal_id,world_id,timeline_id,space_id,decision,reason_code,subject,command_id,entry_id,accessed_at)
        SELECT 'a','viewer','town','branch','beacon.gallery',decision,reason,subject,cmd,entry,now() - interval '10 years'
        FROM (VALUES ('allow','served','counterfactual-why',NULL,'{"actualOutcome":"private choice"}'),
                     ('deny','authority-mismatch','causal-chain','private-command',NULL)) v(decision,reason,subject,cmd,entry);
      INSERT INTO clockgrove.inspection_outcomes
        (accessed_at,operation,status,allowed,page,listed_world_ids,conversation_shown,calls)
        SELECT now() - interval '91 days','journal',401,false,'{}','{}',false,'[]' FROM generate_series(1,301);
      SELECT clockgrove.record_inspection_outcome(NULL,NULL,NULL,NULL,NULL,'journal',401,'{}','{}',NULL,false,'[]')`);
    expect(await count()).toBe("302|2|2|2");
    await sweep();

    expect(await count()).toBe("1|2|2|2");
    expect(
      await sql(
        "SELECT expires_at = accessed_at + interval '90 days' FROM clockgrove.inspection_outcomes WHERE world_id IS NULL",
      ),
    ).toBe("t");

    await sql(`INSERT INTO clockgrove_birth.kept_worlds (tenant_id,world_id,person_id,guest,expiring)
      VALUES ('a','town','viewer',false,true);
      SET ROLE clockgrove_migrator;
      SELECT clockgrove.delete_kept_worlds('a',ARRAY['town'])`);
    await sweep();
    expect(await count()).toBe("1|2|2|2");
    expect(
      await sql(`SELECT count(*) FROM (
      SELECT expires_at FROM clockgrove.inspection_outcomes WHERE tenant_id='a'
      UNION ALL SELECT expires_at FROM clockgrove.inspector_accesses WHERE tenant_id='a'
    ) evidence WHERE expires_at BETWEEN now()+interval '89 days' AND now()+interval '90 days'`),
    ).toBe("4");
    expect(
      await sql(`SELECT principal_id,decision,space_id,command_id,entry_id
        FROM clockgrove.inspector_accesses WHERE tenant_id='a' ORDER BY decision`),
    ).toBe("viewer|allow|[redacted]||[redacted]\nviewer|deny|[redacted]|[redacted]|");
    // Move only the disposable fixture's deadlines across the boundary.
    await sql(`ALTER TABLE clockgrove.inspector_accesses DISABLE TRIGGER inspector_accesses_immutable_rows;
      UPDATE clockgrove.inspector_accesses SET expires_at=now() WHERE tenant_id='a';
      ALTER TABLE clockgrove.inspector_accesses ENABLE TRIGGER inspector_accesses_immutable_rows;
      UPDATE clockgrove.inspection_outcomes SET expires_at=now() WHERE tenant_id='a'`);
    await sweep();
    expect(await count()).toBe("1|0|0|2");
  });
});
