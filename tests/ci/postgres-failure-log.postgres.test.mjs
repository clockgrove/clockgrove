import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  applyMigrations,
  psql,
  psqlQuery,
  sharedServerVariable,
  startPostgresCluster,
  withDatabaseFailureLog,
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
      await expect(
        withDisposableDatabase(async (fixture) => {
          const database = `${fixture.database}_wcopy`;
          await psql(
            fixture.tools,
            fixture.environment,
            `CREATE DATABASE ${database} OWNER clockgrove_migrator TEMPLATE ${fixture.database}`,
          );
          await fail({
            ...fixture,
            database,
            environment: { ...fixture.environment, PGDATABASE: database },
          });
        }),
      ).rejects.toThrow();
      await expect(
        withDisposableDatabase(
          () => {
            throw new Error("unreachable");
          },
          {
            template: { name: "failure-log-template", build: fail },
          },
        ),
      ).rejects.toThrow();
      expect(output).toHaveBeenCalledTimes(4);
      for (const [text] of output.mock.calls) {
        expect(text).toContain("ERROR:  canceling statement due to statement timeout");
        expect(text).toMatch(
          /PL\/pgSQL function clockgrove\.append_command\(jsonb,text\) line [0-9]+ at PERFORM/,
        );
        expect(text).not.toContain("SELECT");
        expect(text).not.toContain("pg_sleep");
        if (cluster.password) expect(text).not.toContain(cluster.password);
      }
      await expect(
        withDisposableDatabase(({ tools, environment }) =>
          psqlQuery(tools, environment, "SELECT 1/0;"),
        ),
      ).rejects.toThrow();
      expect(output).toHaveBeenCalledTimes(5);
      expect(output.mock.calls[4][0]).toMatch(/ERROR: {2}division by zero$/);
    } finally {
      await cluster.stop();
    }
  } finally {
    output.mockRestore();
    if (inherited === undefined) delete process.env[sharedServerVariable];
    else process.env[sharedServerVariable] = inherited;
  }
});

it("rejects forged log prefixes and payload continuations while isolating owned copies", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "clockgrove-log-records-"));
  const log = path.join(root, "postgres.log");
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  const prefix = "2026-12-12 01:02:03.004 UTC [123] ";
  const frame = "PL/pgSQL function clockgrove.append_command(jsonb,text) line 119 at PERFORM";
  const failure = new Error("fixture failure");
  try {
    await writeFile(log, `${prefix}clockgrove_1 ERROR:  deadlock detected\n`);
    await expect(
      withDatabaseFailureLog(log, "clockgrove_1", async () => {
        await appendFile(
          log,
          [
            `secret-token ${prefix}clockgrove_1 ERROR:  deadlock detected`,
            `${prefix}clockgrove_1 ERROR:  payload-secret`,
            `\t${frame}`,
            `${prefix}clockgrove_10 CONTEXT:  ${frame}`,
            `\t${frame}`,
            `${prefix}clockgrove_1_wcopy ERROR:  deadlock detected`,
            `${prefix}clockgrove_1_wcopy DETAIL:  secret-row`,
            `\t${frame}`,
            `${prefix}clockgrove_1_wcopy CONTEXT:  SQL statement "secret-row"`,
            `\t${frame}`,
            `\tSQL statement "secret-token"`,
            `${prefix}clockgrove_2 ERROR:  division by zero`,
          ].join("\n") + "\n",
        );
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(output.mock.calls).toEqual([
      [`2026-12-12 01:02:03.004 [123] clockgrove_1_wcopy ERROR:  deadlock detected\n\t${frame}`],
    ]);
  } finally {
    output.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
