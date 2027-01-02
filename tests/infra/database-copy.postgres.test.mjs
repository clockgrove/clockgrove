// test-tier: 1
// test-seconds: 28.8
// test-reason: Runs the deployment copy through real PostgreSQL sessions.
// test-claim: A populated upgrade has bounded frozen trips and releases writes on restore failure. Only a successful switch empties the former encrypted database.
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

it("empties an encrypted world's former database only after successful routing", async () => {
  await withCopy(async ({ query, candidate, copy, activate, resume }) => {
    await query(`INSERT INTO clockgrove.worlds (tenant_id,world_id,lifecycle_status,encrypted_player_journal)
      VALUES ('town','private','ready',true);
      INSERT INTO clockgrove.player_journal_keys VALUES
      ('town','private','player','key',decode(repeat('ab',61),'hex'))`);
    const keys = "SELECT count(*) FROM clockgrove.player_journal_keys";
    const restored = [];
    await copy();
    await expect(
      activate(
        async () => {
          throw new Error("routing failed");
        },
        async (version) => restored.push(version),
      ),
    ).rejects.toThrow("routing failed");
    expect(restored).toEqual(["previous"]);
    expect((await query(keys)).trim()).toBe("1");
    expect((await candidate("SELECT to_regnamespace('clockgrove') IS NULL")).trim()).toBe("t");
    await query("UPDATE clockgrove.tenants SET display_name = 'Reopened'");
    await copy();
    await activate(
      async () => {
        expect((await query(keys)).trim()).toBe("1");
      },
      async (version) => restored.push(version),
    );
    expect(restored).toEqual(["previous"]);
    expect(
      (
        await query("SELECT count(*) FROM pg_namespace WHERE nspname ~ '^clockgrove(_.*)?$'")
      ).trim(),
    ).toBe("0");
    await expect(resume(true)).rejects.toThrow(
      /emptied.*redeploy the earlier version.*restore a backup/u,
    );
    await resume(false);
    expect((await candidate(keys)).trim()).toBe("1");
    await candidate("UPDATE clockgrove.tenants SET display_name = 'Serving'");
  });
});
