import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterAll, expect, it, vi } from "vitest";
import {
  applyMigrations,
  databaseCreateOptions,
  psql,
  psqlQuery,
  sharedServerVariable,
  startPostgresCluster,
  withDatabaseFailureLog,
  withDisposableDatabase,
} from "../../scripts/database/lib.mjs";

// The shared server both borrower tests use, as a Vitest run's global setup serves it
// (packages/testkit/src/postgres.mjs): its migrated baseline is `clockgrove_baseline`, and each
// borrower claims a copy. Started once, on first use; the held-fixture test's nested run inherits it.
let sharedServer;
const startSharedServer = () =>
  (sharedServer ??= (async () => {
    const cluster = await startPostgresCluster();
    try {
      await psql(
        cluster.tools,
        cluster.environment,
        "ALTER DATABASE clockgrove RENAME TO clockgrove_baseline",
      );
      await applyMigrations(cluster.tools, {
        ...cluster.environment,
        PGDATABASE: "clockgrove_baseline",
      });
    } catch (error) {
      await cluster.stop();
      throw error;
    }
    return cluster;
  })());
const serverVariable = (cluster) =>
  JSON.stringify({
    tools: cluster.tools,
    host: cluster.socketDirectory ?? "127.0.0.1",
    port: cluster.port,
    password: cluster.password,
    logPath: cluster.logPath,
  });
afterAll(async () => {
  await (await sharedServer?.catch(() => undefined))?.stop();
});

// The two borrower tests run side by side. They share only the server: the held-fixture test's
// nested run gets its own environment, so the variable this test sets never reaches it. The
// log-record test, which also spies on console.error, runs after both.
it.concurrent("prints only this failed borrower's server timeout and function context", async ({
  expect,
}) => {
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
        `SET application_name='failure-log-token';
        SET statement_timeout='20ms';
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
    // The dedicated borrower reads the unset variable when it starts; the shared server starts
    // beside it.
    const dedicated = expect(
      withDisposableDatabase(async (fixture) => {
        await psql(
          fixture.tools,
          fixture.environment,
          `CREATE DATABASE "provisioning_1_fixture/reference-world" ${databaseCreateOptions}`,
        );
        await fail({
          ...fixture,
          environment: {
            ...fixture.environment,
            PGDATABASE: "provisioning_1_fixture/reference-world",
          },
        });
      }),
    ).rejects.toThrow();
    const [, cluster] = await Promise.all([dedicated, startSharedServer()]);
    process.env[sharedServerVariable] = serverVariable(cluster);
    await expect(withDisposableDatabase(fail)).rejects.toThrow();
    await expect(
      withDisposableDatabase(async (fixture) => {
        const database = `${fixture.database}_wcopy_fixture/reference-world`;
        await psql(
          fixture.tools,
          fixture.environment,
          `CREATE DATABASE "${database}" OWNER clockgrove_migrator TEMPLATE ${fixture.database}`,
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
      // Where the timeout lands inside append_command depends on timing: PostgreSQL names the
      // PERFORM or the enclosing statement block. Either is the function context this proves.
      expect(text).toMatch(
        /PL\/pgSQL function clockgrove\.append_command\(jsonb,text\) line [0-9]+ at (PERFORM|statement block)/,
      );
      expect(text).not.toContain("SELECT");
      expect(text).not.toContain("pg_sleep");
      expect(text).not.toContain("failure-log-token");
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
    output.mockRestore();
    if (inherited === undefined) delete process.env[sharedServerVariable];
    else process.env[sharedServerVariable] = inherited;
  }
});

it.concurrent("prints held-fixture timeout context only for the failing test interval", async ({
  expect,
}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "clockgrove-held-log-"));
  const fixture = path.join(root, "held.postgres.test.ts");
  const config = path.join(root, "vitest.config.mjs");
  const repository = new URL("../../", import.meta.url).pathname;
  const runtimeConfig = new URL("../../apps/runtime/vitest.runtime.config.ts", import.meta.url)
    .pathname;
  const worldFixture = new URL("../../apps/runtime/test/world-fixture.ts", import.meta.url)
    .pathname;
  const database = new URL("../../scripts/database/lib.mjs", import.meta.url).pathname;
  const journalFixture = new URL("../../apps/runtime/test/journal-request.ts", import.meta.url)
    .pathname;
  const frame =
    "PL/pgSQL function self_closed_declaration_timeout() line 1 during statement block local variable initialization";
  const sharedBorrower = new URL("../../packages/testkit/src/postgres.mjs", import.meta.url)
    .pathname;
  const vitest = new URL("../../node_modules/vitest/dist/index.js", import.meta.url).pathname;
  try {
    await writeFile(
      config,
      `import config from ${JSON.stringify(runtimeConfig)};
      const project = config.test.projects[2];
      export default { ...project, test: { ...project.test, globalSetup: [],
        include: [${JSON.stringify(fixture)}], exclude: [], maxWorkers: 1 } };`,
    );
    await writeFile(
      fixture,
      `import { beforeAll, afterAll, expect, it } from ${JSON.stringify(vitest)};
      import { borrowDatabase } from ${JSON.stringify(sharedBorrower)};
      import { connect, holdCluster } from ${JSON.stringify(worldFixture)};
      import { openJournalDatabase } from ${JSON.stringify(journalFixture)};
      const failAfterProof = () => { throw new Error("self-closed unnamed timeout assertions passed"); };
      import { psqlQuery, sharedServerVariable, withDisposableDatabase } from ${JSON.stringify(database)};
      const sharedServer = process.env.FAILURE_LOG_SHARED_SERVER;
      let held;
      beforeAll(async () => { held = await holdCluster(async ({tools, environment}) => {
        await psqlQuery(tools, environment, "CREATE FUNCTION public.held_timeout() RETURNS void LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1); END $$");
        await psqlQuery(tools, environment, "CREATE FUNCTION public.initialized_timeout() RETURNS void LANGUAGE plpgsql AS $$ DECLARE waited int := (SELECT 1 FROM pg_sleep(1)); BEGIN END $$");
      }); });
      afterAll(async () => { await held.close(); });
      it("passing interval is silent", async () => {
        const {tools, environment} = held.fixture;
        await psqlQuery(tools, environment, "SELECT 1/0").catch(() => {});
        const closed = await holdCluster(async () => {});
        try {
          await psqlQuery(closed.fixture.tools, closed.fixture.environment, "SELECT 1/0").catch(() => {});
        } finally { await closed.close(); }
      });
      const borrow = async (fails) => {
        for (const shared of [false, true]) {
          const inherited = process.env[sharedServerVariable];
          if (shared) process.env[sharedServerVariable] = sharedServer;
          try {
            await withDisposableDatabase(async ({tools, environment}) => {
              await psqlQuery(tools, environment, "CREATE FUNCTION public.borrowed_timeout() RETURNS void LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1); END $$");
              await psqlQuery(tools, environment, fails ? "SET statement_timeout='20ms'; SELECT public.borrowed_timeout()" : "SELECT 1/0").catch(() => {});
            });
          } finally {
            if (inherited === undefined) delete process.env[sharedServerVariable];
            else process.env[sharedServerVariable] = inherited;
          }
        }
      };
      it("passing ordinary borrowers are silent", async () => { await borrow(false); });
      it("released ordinary borrowers report after assertion failure", async () => {
        await borrow(true);
        expect("actual").toBe("expected");
      });
      it("failing interval reports context", async () => {
        try {
          const {tools, environment} = held.fixture;
          await psqlQuery(tools, environment, "SET statement_timeout='20ms'; SELECT public.held_timeout()").catch(() => {});
          const client = connect(environment);
          try {
            await client.query("SET statement_timeout='20ms'");
            await client.query("SELECT public.initialized_timeout()").catch(() => {});
          } finally { await client.close(); }
          expect("actual").toBe("expected");
        } finally { await held.close(); }
      });
      it("closes its own journal fixture before reporting", async () => {
        const inherited = process.env[sharedServerVariable];
        process.env[sharedServerVariable] = sharedServer;
        let journal;
        try {
          journal = await openJournalDatabase(1);
          await journal.truth("CREATE FUNCTION public.self_closed_declaration_timeout() RETURNS void LANGUAGE plpgsql AS $$ DECLARE waited int := (SELECT 1 FROM pg_sleep(1)); BEGIN END $$");
          const client = journal.clients[0];
          await client.query("SET application_name = ''");
          expect((await client.query("SHOW application_name")).rows).toEqual([{ application_name: "" }]);
          await client.query("SET statement_timeout='20ms'");
          await expect(client.query("SELECT public.self_closed_declaration_timeout(), 'secret-row-payload'")).rejects.toMatchObject({
            code: "57014", where: ${JSON.stringify(frame)},
          });
          failAfterProof();
        } finally {
          try { await journal?.close(); }
          finally {
            if (inherited === undefined) delete process.env[sharedServerVariable];
            else process.env[sharedServerVariable] = inherited;
          }
        }
      });
      let releasePassing, releaseFailure;
      const passingStarted = new Promise(resolve => { releasePassing = resolve; });
      const failureReleased = new Promise(resolve => { releaseFailure = resolve; });
      const concurrentTimeout = async ({tools, environment}, name) => {
        await psqlQuery(tools, environment, "CREATE FUNCTION public." + name + "() RETURNS void LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1); END $$");
        await psqlQuery(tools, environment, "SET statement_timeout='20ms'; SELECT public." + name + "()").catch(() => {});
      };
      it.concurrent("overlapping failed borrowers keep their context", async () => {
        try {
          await withDisposableDatabase(async fixture => {
            await passingStarted;
            await concurrentTimeout(fixture, "concurrent_failed_dedicated");
          }, {settings: ["fsync=off"]});
          await borrowDatabase(JSON.parse(sharedServer),
            fixture => concurrentTimeout(fixture, "concurrent_failed_shared"));
        } finally { releaseFailure(); }
        expect("actual").toBe("expected");
      });
      it.concurrent("overlapping passing borrowers stay silent", async () => {
        releasePassing();
        await failureReleased;
        await withDisposableDatabase(fixture => concurrentTimeout(fixture, "concurrent_passing_dedicated"),
          {settings: ["fsync=off"]});
        await borrowDatabase(JSON.parse(sharedServer),
          fixture => concurrentTimeout(fixture, "concurrent_passing_shared"));
      });`,
    );
    // The nested run's borrowers own their servers unless a test lends them the file's shared one.
    const shared = serverVariable(await startSharedServer());
    const child = spawn(
      process.execPath,
      [path.join(repository, "node_modules/vitest/vitest.mjs"), "run", "--config", config],
      {
        cwd: repository,
        env: { ...process.env, [sharedServerVariable]: "", FAILURE_LOG_SHARED_SERVER: shared },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let text = "";
    child.stdout.on("data", (chunk) => {
      text += chunk;
    });
    child.stderr.on("data", (chunk) => {
      text += chunk;
    });
    const [exit] = await once(child, "exit");
    text = stripVTControlCharacters(text);
    expect(exit, text).toBe(1);
    expect(text).toContain("Error: self-closed unnamed timeout assertions passed");
    expect(
      text.split("ERROR:  canceling statement due to statement timeout\n\t" + frame + "\n"),
    ).toHaveLength(2);
    expect(text.split("\t" + frame + "\n")).toHaveLength(2);
    expect(text).not.toMatch(
      /secret-row-payload|SELECT public\.self_closed_declaration_timeout|pg_sleep/,
    );
    expect(text).toContain("ERROR:  canceling statement due to statement timeout");
    expect(text).toContain("\tPL/pgSQL function held_timeout() line 1 at PERFORM\n");
    expect(text).toContain(
      "PL/pgSQL function initialized_timeout() line 1 during statement block local variable initialization",
    );
    expect(text.match(/PL\/pgSQL function borrowed_timeout\(\) line 1 at PERFORM/g)).toHaveLength(
      2,
    );
    for (const name of ["concurrent_failed_dedicated", "concurrent_failed_shared"])
      expect(
        text.match(new RegExp("PL/pgSQL function " + name + "\\(\\) line 1 at PERFORM", "g")),
        text,
      ).toHaveLength(1);
    expect(text).not.toContain("PL/pgSQL function concurrent_passing_");
    expect(text).not.toContain("ERROR:  division by zero");
    expect(text).not.toContain("SELECT public.held_timeout");
  } finally {
    await rm(root, { recursive: true, force: true });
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
    await writeFile(log, `${prefix}clockgrove_1 [secret-token] ERROR:  deadlock detected\n`);
    await expect(
      withDatabaseFailureLog(log, "clockgrove_1", async () => {
        await appendFile(
          log,
          [
            `secret-token ${prefix}clockgrove_1 [secret-token] ERROR:  deadlock detected`,
            `${prefix}clockgrove_1 [secret-token] ERROR:  payload-secret`,
            `\t${frame}`,
            `${prefix}clockgrove_10 [secret-token] CONTEXT:  ${frame}`,
            `\t${frame}`,
            `${prefix}clockgrove_1_wcopy [secret-token] [bracketed-token] ERROR:  deadlock detected`,
            `${prefix}clockgrove_1_wcopy [secret-token] DETAIL:  secret-row`,
            `\t${frame}`,
            `${prefix}clockgrove_1_wcopy [secret-token] [bracketed-token] CONTEXT:  SQL statement "secret-row"`,
            `\t${frame}`,
            `\tSQL statement "secret-token`,
            `\tPL/pgSQL function secret_row_payload() line 1 at PERFORM`,
            `\tsecret-token"`,
            `\t${frame}`,
            `${prefix}clockgrove_2 [secret-token] ERROR:  division by zero`,
          ].join("\n") + "\n",
        );
        await appendFile(
          log,
          `${prefix}clockgrove_2 [secret-token] ERROR:  division by zero\n`.repeat(30_000),
        );
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(output.mock.calls).toEqual([
      [`2026-12-12 01:02:03.004 [123] clockgrove_1_wcopy ERROR:  deadlock detected\n\t${frame}`],
    ]);
    output.mockClear();
    await expect(
      withDatabaseFailureLog(log, undefined, async () => {
        await appendFile(
          log,
          `${prefix}clockgrove-template/world [secret-token] [bracketed-token] ERROR:  deadlock detected\n${prefix}clockgrove-template/world [secret-token] [bracketed-token] CONTEXT:  ${frame}\n`,
        );
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(output.mock.calls).toEqual([
      [
        `2026-12-12 01:02:03.004 [123] clockgrove-template/world ERROR:  deadlock detected\n2026-12-12 01:02:03.004 [123] clockgrove-template/world CONTEXT:  ${frame}`,
      ],
    ]);
  } finally {
    output.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
