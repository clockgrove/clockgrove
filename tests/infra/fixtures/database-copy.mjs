import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { prepareDatabase, withReleaseLock } from "../../../scripts/ci/database-release.mjs";
import { activateRelease, recordDeploymentPhase } from "../../../scripts/ci/deploy.mjs";
import {
  applyMigrations,
  databaseCreateOptions,
  psql,
  psqlQuery,
  withDisposableDatabase,
} from "../../../scripts/database/lib.mjs";

// Count turns, not TCP chunks. A streamed COPY can span many chunks in one direction.
// For the standalone benchmark add the whole RTT on the first reply to each request.
export async function withCopy(operation, latency = 0) {
  return withDisposableDatabase(
    async ({
      tools,
      environment,
      database: source,
      temporaryRoot: work,
      withLoopbackTransport,
    }) => {
      const destination = source + "_copy";
      await applyMigrations(tools, environment);
      await psql(
        tools,
        environment,
        `CREATE DATABASE ${destination} ${databaseCreateOptions};
    INSERT INTO clockgrove.tenants VALUES ('town','Town');
    INSERT INTO clockgrove.worlds (tenant_id,world_id,lifecycle_status) VALUES ('town','market','ready');`,
      );
      const query = (sql) => psqlQuery(tools, environment, sql);
      const tables = Number(
        await query("SELECT count(*) FROM pg_tables WHERE schemaname ~ '^clockgrove(_.*)?$'"),
      );
      let trips = 0;
      let frozen = false;
      const server = createServer((client) => {
        const upstream = createConnection(
          environment.PGHOST.startsWith("@")
            ? "\0" + environment.PGHOST.slice(1) + "/.s.PGSQL." + environment.PGPORT
            : { host: environment.PGHOST, port: Number(environment.PGPORT) },
        );
        let waiting = false;
        client.on("data", () => {
          if (!waiting && frozen) trips++;
          waiting = true;
        });
        client.pipe(upstream);
        upstream.on("data", async (chunk) => {
          if (waiting && frozen && latency) {
            upstream.pause();
            await delay(latency);
            upstream.resume();
          }
          waiting = false;
          client.write(chunk);
        });
        upstream.on("end", () => client.end());
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const migrationEnv = {
        ...environment,
        PGHOST: "127.0.0.1",
        PGPORT: String(server.address().port),
        PGDATABASE: destination,
        PGSSLMODE: "disable",
      };
      try {
        return await withLoopbackTransport(
          async (port) => {
            const owner = new URL(`postgres://clockgrove_admin@127.0.0.1:${port}/${source}`);
            owner.password = environment.PGPASSWORD ?? "";
            const copy = async (failRestore = false) => {
              trips = 0;
              const messages = [];
              const phase = (name, cmd, args, options) => {
                if (failRestore && name === "database restore") options.input += "\nSELECT 1/0;\n";
                return recordDeploymentPhase({ phases: [] }, {}, name, cmd, args, options);
              };
              const result = await withReleaseLock(
                owner.href,
                async (lock) => {
                  let start;
                  const freeze = async (name) => {
                    await lock.freeze(name);
                    start = performance.now();
                    frozen = true;
                  };
                  try {
                    await prepareDatabase({
                      source,
                      destination,
                      phase,
                      work,
                      migrationEnv,
                      change: "upgrade",
                      freeze,
                    });
                    return { trips, tables, ms: Math.round(performance.now() - start) };
                  } finally {
                    frozen = false;
                  }
                },
                console.error,
                (line) => messages.push(line),
              );
              return { ...result, messages };
            };
            return operation({
              copy,
              query,
              activate: (publish, restore) =>
                withReleaseLock(owner.href, async (lock) => {
                  await lock.freeze(source);
                  await activateRelease(
                    { version: "previous" },
                    publish,
                    restore,
                    lock,
                    destination,
                  );
                }),
              resume: (former) =>
                withReleaseLock(owner.href, (lock) =>
                  lock.resumeSource(former ? source : destination),
                ),
              candidate: (sql) => psqlQuery(tools, migrationEnv, sql),
            });
          },
          { reuseSessions: false },
        );
      } finally {
        server.close();
        await psql(tools, environment, `DROP DATABASE ${destination}`);
      }
    },
  );
}

export const measureCopy = (latency) =>
  withCopy(
    async ({ copy, candidate }) => ({
      ...(await copy()),
      data: (await candidate("SELECT world_id FROM clockgrove.worlds")).trim(),
    }),
    latency,
  );

if (import.meta.main) console.log(await measureCopy(35));
