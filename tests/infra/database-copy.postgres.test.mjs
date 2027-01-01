// test-tier: 1
// test-seconds: 18.3
// test-reason: Runs the deployment copy through real PostgreSQL sessions.
// test-claim: A populated upgrade has bounded frozen trips and releases writes on restore failure.
import { expect, it } from "vitest";
import { withCopy } from "./fixtures/database-copy.mjs";

it("bounds frozen copy trips independently of functions, policies and rows", async () => {
  await withCopy(async ({ copy, query, candidate }) => {
    const first = await copy();
    // One COPY out, COPY in and end-of-data reply per table. Allow a fourth
    // exchange per table for catalog lookups, sequences and session setup.
    expect(first.trips).toBeGreaterThanOrEqual(3 * first.tables);
    expect(first.trips).toBeLessThanOrEqual(4 * first.tables);
    expect(first.messages).toEqual([expect.stringMatching(/^database writes frozen for \d+ ms$/u)]);
    expect((await candidate("SELECT world_id FROM clockgrove.worlds")).trim()).toBe("market");
    await query(`DO $$
      BEGIN
        FOR i IN 1..100 LOOP
          EXECUTE format('CREATE FUNCTION clockgrove.f%s() RETURNS text LANGUAGE sql AS %L', i, 'SELECT ''a;b''');
          EXECUTE format('CREATE POLICY p%s ON clockgrove.tenants USING (false)', i);
        END LOOP;
      END $$;
      INSERT INTO clockgrove.tenants SELECT 'town-'||i,'Town' FROM generate_series(1,10000) i;`);
    expect((await copy()).trips).toBe(first.trips);
    expect(
      (await candidate("SELECT clockgrove.f100(), count(*) FROM clockgrove.tenants")).trim(),
    ).toBe("a;b|10001");
    expect(
      (
        await candidate(
          "SELECT count(*) FROM pg_policies WHERE schemaname='clockgrove' AND tablename='tenants' AND policyname='p100'",
        )
      ).trim(),
    ).toBe("1");
    await expect(copy(true)).rejects.toThrow("database restore failed");
    expect((await candidate("SELECT count(*) FROM clockgrove.tenants")).trim()).toBe("0");
    expect(
      (
        await query(
          "UPDATE clockgrove.tenants SET display_name='Open' WHERE tenant_id='town' RETURNING display_name",
        )
      ).trim(),
    ).toContain("Open");
  });
});
