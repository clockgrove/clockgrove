import { expect, it, vi } from "vitest";
import {
  psql,
  psqlQuery,
  sharedServerVariable,
  startPostgresCluster,
  withDisposableDatabase,
} from "../../scripts/database/lib.mjs";

it("prints only this failed borrower's server timeout and function context", async () => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  const inherited = process.env[sharedServerVariable];
  delete process.env[sharedServerVariable];
  const fail = async ({ tools, environment }) => {
    await psql(
      tools,
      environment,
      `CREATE FUNCTION timeout_fixture() RETURNS void LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(10); END $$;`,
    );
    await psqlQuery(tools, environment, "SET statement_timeout='20ms'; SELECT timeout_fixture();");
  };
  try {
    await expect(withDisposableDatabase(fail)).rejects.toThrow();
    const cluster = await startPostgresCluster();
    try {
      await psql(cluster.tools, cluster.environment, "CREATE DATABASE clockgrove_baseline;");
      process.env[sharedServerVariable] = JSON.stringify({
        tools: cluster.tools,
        host: cluster.socketDirectory ?? "127.0.0.1",
        port: cluster.port,
        password: cluster.password,
        logPath: cluster.logPath,
      });
      await expect(withDisposableDatabase(fail)).rejects.toThrow();
      expect(output).toHaveBeenCalledTimes(2);
      for (const [text] of output.mock.calls) {
        expect(text).toContain("ERROR:  canceling statement due to statement timeout");
        expect(text).toContain("CONTEXT:  PL/pgSQL function timeout_fixture() line 1 at PERFORM");
        expect(text).not.toContain("SELECT");
        expect(text).not.toContain("pg_sleep");
        if (cluster.password) expect(text).not.toContain(cluster.password);
      }
    } finally {
      await cluster.stop();
    }
  } finally {
    output.mockRestore();
    if (inherited === undefined) delete process.env[sharedServerVariable];
    else process.env[sharedServerVariable] = inherited;
  }
});
