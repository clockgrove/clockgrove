import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import {
  applyMigrations,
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
    await applyMigrations(tools, environment);
    const lock = spawn(tools.psql, ["--no-psqlrc", "--quiet", "--tuples-only", "--no-align"], {
      env: environment,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const exited = once(lock, "exit");
    const ready = once(lock.stdout, "data");
    lock.stdin.write(
      "BEGIN; LOCK clockgrove.command_receipts IN ACCESS EXCLUSIVE MODE; SELECT 'locked';\n",
    );
    try {
      expect(String((await ready)[0]).trim()).toBe("locked");
      await psqlQuery(
        tools,
        environment,
        `SET statement_timeout='20ms';
        SET app.tenant_id='tenant-fixture';
        SET app.journal_command='{"tenantId":"tenant-fixture","commandId":"command-fixture"}';
        SELECT clockgrove.append_command('{"commandId":"command-fixture","outcome":"rejected","events":[],"dispatches":[],"stableResult":null,"projectionDelta":null}');`,
      );
    } finally {
      lock.stdin.end("ROLLBACK;\n");
      await exited;
    }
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
        expect(text).toMatch(
          /CONTEXT: {2}PL\/pgSQL function clockgrove\.append_command\(jsonb,text\) line [0-9]+ at PERFORM/,
        );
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
