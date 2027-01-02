import { Socket } from "node:net";
import pg from "pg";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { clientEnvironment, sharedServerVariable } from "../../../scripts/database/lib.mjs";

/** The protocol messages `adminSql` prints from, as pg's connection emits them. */
interface Messages {
  on(event: "rowDescription", listener: () => void): void;
  on(event: "dataRow", listener: (message: { fields: (string | null)[] }) => void): void;
  on(event: "commandComplete", listener: (message: { text: string }) => void): void;
}

/**
 * Runs `sql` as the fixture's admin role on a session of its own and answers what
 * `psql --tuples-only --no-align --command` prints, trimmed (issue 1191). Each statement's result
 * comes in order: a result with rows prints them, fields joined by `|` and NULL as empty, followed
 * by its command tag for INSERT, UPDATE, DELETE or MERGE … RETURNING; a result without rows prints
 * its command tag. One connection per call, as one psql process per call opened, so sessions,
 * `pg_stat_activity` and locks are as before; only the process spawn is gone. A refusal throws
 * psql's `ERROR:  …` text.
 */
export async function adminSql(
  environment: Readonly<Record<string, string | undefined>>,
  sql: string,
): Promise<string> {
  const { PGHOST: host, PGPORT: port, PGUSER: user } = environment;
  // Loopback mode carries a password; socket mode is a Linux abstract socket (`@name`).
  const abstract =
    environment.PGPASSWORD === undefined && host?.startsWith("@")
      ? `\0${host.slice(1)}/.s.PGSQL.${port}`
      : undefined;
  const client = new pg.Client({
    host: abstract === undefined ? host : "localhost",
    port: Number(port),
    user,
    password: environment.PGPASSWORD,
    database: environment.PGDATABASE,
    // psql's own name in pg_stat_activity, unless PGAPPNAME names another.
    fallback_application_name: "psql",
    ...(abstract === undefined
      ? {}
      : {
          stream: () => {
            const socket = new Socket();
            const connect = socket.connect.bind(socket);
            socket.connect = (() => connect(abstract)) as typeof socket.connect;
            return socket;
          },
        }),
  });
  client.on("error", () => undefined);
  const lines: string[] = [];
  let rows: (string | null)[][] | undefined;
  try {
    await client.connect();
    const messages = (client as unknown as { connection: Messages }).connection;
    messages.on("rowDescription", () => {
      rows = [];
    });
    messages.on("dataRow", ({ fields }) => {
      rows?.push(fields);
    });
    messages.on("commandComplete", ({ text: tag }) => {
      if (rows !== undefined)
        for (const row of rows) lines.push(row.map((value) => value ?? "").join("|"));
      if (rows === undefined || /^(?:INSERT|UPDATE|DELETE|MERGE)\b/u.test(tag)) lines.push(tag);
      rows = undefined;
    });
    await client.query(sql);
    return lines.join("\n").trim();
  } catch (error) {
    const refusal = error as Partial<pg.DatabaseError>;
    if (refusal?.severity === undefined) throw error;
    throw new Error(
      [
        `${refusal.severity}:  ${refusal.message}`,
        ...(refusal.detail ? [`DETAIL:  ${refusal.detail}`] : []),
        ...(refusal.hint ? [`HINT:  ${refusal.hint}`] : []),
        ...(refusal.where ? [`CONTEXT:  ${refusal.where}`] : []),
      ].join("\n"),
      { cause: error },
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** `psql`-style SQL as the shared test server's admin role, which row security hides nothing from, on the world's own database. */
export async function worldDatabase(runtime: {
  query(text: string): Promise<{ readonly rows: readonly unknown[] }>;
}) {
  const shared = process.env[sharedServerVariable];
  if (shared === undefined)
    throw new Error("the world's database is not on the shared test server");
  const server = JSON.parse(shared) as { host: string; port: number; password?: string };
  const [{ name }] = (await runtime.query("SELECT current_database() AS name")).rows as [
    { name: string },
  ];
  const environment = {
    ...clientEnvironment(server.host, server.port, server.password),
    PGDATABASE: name,
  };
  return (sql: string) => adminSql(environment, sql);
}
