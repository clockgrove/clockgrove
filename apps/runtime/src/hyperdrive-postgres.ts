import { AsyncLocalStorage } from "node:async_hooks";
import { Socket } from "node:net";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { Client, type Connection, Query, type QueryResult } from "pg";
import { checkDatabaseWork, databaseFlight } from "./database-work.js";
import { observeBudgets } from "./engine-telemetry.js";
import { playStep, playWait } from "./play-metrics.js";

import { PostgreSqlStatementRefused } from "./statement-refused.js";

export { PostgreSqlStatementRefused };

/** One operation owns one connection, including all authorization and transaction SQL. */
export class HyperdrivePostgreSqlClient implements PostgreSqlClient {
  private opened: Client | undefined;
  private transactionOpen = false;
  private readonly settlements = new Map<string, Parameters<typeof observeBudgets>[0]>();
  private closed = false;
  private connection: Promise<Client> | undefined;
  private connectionFailed = false;
  /** Set while a clean session ends: its work is acknowledged and nothing is left to read. */
  private releasing = false;
  /** The SQLSTATE of the fatal error that ended the session, when the server sent one. */
  private fatalCode: string | undefined;

  /**
   * `bounds`, when given, limits connecting and each query to `timeoutMs` on the client's own
   * settings, so a database that stops answering fails the call instead of holding it.
   */
  constructor(
    private readonly connectionString: string,
    private readonly bounds?: { readonly timeoutMs: number; readonly readOnly?: boolean },
  ) {}

  /** The driver's client, made with the first query: an act on a place's memory sends none. */
  private get client(): Client {
    return (this.opened ??= this.open());
  }

  private open(): Client {
    const { bounds, connectionString } = this;
    const limits = bounds
      ? {
          connectionTimeoutMillis: bounds.timeoutMs,
          query_timeout: bounds.timeoutMs,
          statement_timeout: bounds.timeoutMs,
          ...(bounds.readOnly && { options: "-c default_transaction_read_only=on" }),
        }
      : {};
    let client: Client;
    const url = new URL(connectionString);
    const socketPath = url.searchParams.get("host");
    // Only the local helper's NUL-prefixed full abstract address needs a stream.
    // Ordinary Hyperdrive URLs retain pg's default transport.
    if (socketPath?.startsWith("\0")) {
      url.searchParams.delete("host");
      client = new Client({
        pipeline: true,
        ...limits,
        connectionString: url.toString(),
        stream: () => {
          const socket = new Socket();
          const connect = socket.connect.bind(socket);
          socket.connect = () => connect(socketPath);
          return socket;
        },
      });
    } else {
      client = new Client({ pipeline: true, ...limits, connectionString });
    }
    client.on("notice", ({ code, detail }) => {
      if (code !== "CGUB1" || !detail) return;
      try {
        const snapshot: Parameters<typeof observeBudgets>[0] = JSON.parse(detail);
        const { worldId, category } = snapshot.admission;
        this.settlements.set(JSON.stringify([worldId, category]), snapshot);
      } catch {
        // A diagnostic must never affect the transaction.
      }
    });
    // Keep ownership through end, including errors between awaited queries. Ending a clean session
    // is not part of its operation: the Workers socket's close can fail the pending read or the
    // close itself with an error pg forwards (it ignores only Node's ECONNRESET and EPIPE).
    client.on("error", (error: unknown) => {
      if (this.releasing) return;
      this.connectionFailed = true;
      this.fatalCode ??= sqlState(error);
    });
    return client;
  }

  private readonly flights = new PostgreSqlFlights();
  private setup: SetupStatement[] | undefined;
  private opening: Promise<unknown> | undefined;
  private readCommit = false;

  private transactionEnd = Promise.resolve();

  /** A call can lend the same socket to independent owners, each with its own
   * counting wrapper. Reserve it from BEGIN through finish, including the gap
   * between the first reply and the decision to carry a read commit forward.
   * Standalone statements keep their same-turn batching. */
  borrow(): PostgreSqlClient {
    let turn: Promise<void> | undefined;
    const send = <T>(submit: () => Promise<T>) => (turn ?? this.transactionEnd).then(submit);
    return {
      query: (text, values) => send(() => this.query(text, values)),
      queryWithParts: (parts, text, values) => send(() => this.queryWithParts(parts, text, values)),
      releaseRead: () => send(() => this.releaseRead()),
      beginFlight: (begin, settings) => {
        turn = this.transactionEnd;
        const end = Promise.withResolvers<void>();
        this.transactionEnd = end.promise;
        // Register setup before the owner's statements on the same promise.
        const ready = turn.then(() => this.beginFlight(begin, settings));
        return async (commit) => {
          // On a failed commit the guard calls finish(false) before we can lend again.
          let finished = false;
          try {
            const finish = await ready;
            await finish(commit);
            finished = true;
          } finally {
            if (finished || !commit) {
              turn = undefined;
              end.resolve();
            }
          }
        };
      },
    };
  }

  beginFlight(begin: string, settings: SetupStatement[]) {
    this.setup = [{ text: begin, values: [] }, ...settings];
    return async (commit: boolean) => {
      if (!commit) {
        this.opening = undefined;
        if (this.setup) {
          this.setup = undefined;
          return;
        }
        await this.query("ROLLBACK");
        return;
      }
      // A callback that caught the setup failure still cannot commit or run outside BEGIN.
      await this.opening;
      this.opening = undefined;
      if (!this.setup && /\bREAD ONLY$/u.test(begin)) {
        this.readCommit = true;
        return;
      }
      await this.query("COMMIT");
      this.opening = undefined;
    };
  }

  query(text: string, values: readonly unknown[] = []) {
    return this.run(text, values);
  }

  queryWithParts(parts: SetupStatement[], text: string, values: readonly unknown[]) {
    return this.run(text, values, parts);
  }

  private async run(
    text: string,
    values: readonly unknown[],
    parts?: SetupStatement[],
  ): Promise<{ readonly rows: readonly unknown[] }> {
    if (this.closed) throw new Error("PostgreSQL operation client is closed");
    if (this.opening) await this.opening;
    const setup = this.setup;
    this.setup = undefined;
    const result = this.execute(text, values, setup, parts);
    if (setup) this.opening = result;
    return result;
  }

  private async execute(
    text: string,
    values: readonly unknown[],
    setup?: SetupStatement[],
    parts?: SetupStatement[],
  ) {
    checkDatabaseWork();
    this.assertConnectionHealthy();
    let connected = false;
    try {
      this.connection ??= playWait(
        "databaseMs",
        () => this.client.connect(),
        "database connect",
      ).catch((error: unknown) => {
        this.connectionFailed = true;
        // The server's own refusal keeps its SQLSTATE (53300 too many connections, 28000 login
        // refused); any other failure to connect is 08001, unable to establish a connection.
        this.fatalCode ??= sqlState(error) ?? UNABLE_TO_CONNECT;
        throw new Error("PostgreSQL connection failed");
      });
      await this.connection;
      connected = true;
      this.assertConnectionHealthy();
      // pg preserves serialized JSON strings and binary views without another serializer.
      const prefix = setup ?? [];
      if (parts) prefix.push(...parts);
      const committingRead = this.readCommit;
      if (committingRead) {
        prefix.unshift({ text: "COMMIT", values: [] });
        this.readCommit = false;
      }
      if (setup) this.transactionOpen = true;
      const result = await playWait("databaseMs", () =>
        this.flights.send(this.client, prefix, text, values),
      );
      if (!setup && committingRead) this.transactionOpen = false;
      // Any opening form (`BEGIN READ ONLY`, an isolation level) opens the transaction too.
      if (/^BEGIN\b/u.test(text.trim())) this.transactionOpen = true;
      const ending = /^(?:COMMIT|ROLLBACK)$/u.test(text.trim());
      if (ending) this.transactionOpen = false;
      // A statement outside a transaction commits itself, as a talk's whole answer does.
      if (!this.transactionOpen) {
        if (!ending || result.command === "COMMIT") {
          for (const snapshot of this.settlements.values()) observeBudgets(snapshot);
        }
        this.settlements.clear();
      }
      this.assertConnectionHealthy();
      return { rows: result.rows };
    } catch (error) {
      const ending = sqlState(error);
      if (ending !== undefined && SESSION_ENDING.test(ending)) {
        this.fatalCode ??= ending;
        this.connectionFailed = true;
      }
      this.assertConnectionHealthy(!connected);
      // Preserve SQLSTATE for journal conflict mapping without exposing driver details.
      const databaseError = error as { code?: unknown; detail?: unknown; where?: unknown } | null;
      const code = sqlState(error);
      const failure =
        code === undefined
          ? new Error("PostgreSQL query failed")
          : new PostgreSqlStatementRefused("PostgreSQL query failed");
      if (code !== undefined) Object.assign(failure, { code });
      const context =
        typeof databaseError?.where === "string" ? databaseError.where.split("\n") : [];
      const frame =
        /^PL\/pgSQL function [a-zA-Z_][a-zA-Z_0-9.]*\([a-zA-Z_0-9, .[\]]*\) line [0-9]+(?: at [a-zA-Z ]+| during statement block local variable initialization)?$/;
      const sqlStart = context.findIndex((line) => /^SQL (?:statement|expression) "/.test(line));
      const lastQuote = context.findLastIndex((line) => line.includes('"'));
      const sqlEnd =
        sqlStart >= 0 &&
        lastQuote === sqlStart &&
        context[sqlStart]!.indexOf('"') === context[sqlStart]!.lastIndexOf('"')
          ? context.length
          : lastQuote;
      // PostgreSQL quotes SQL without escaping it; even frame-shaped lines inside are payload.
      const where = context
        .filter(
          (line, index) => frame.test(line) && (sqlStart < 0 || index < sqlStart || index > sqlEnd),
        )
        .join("\n");
      if (where) Object.assign(failure, { where });
      // Only these journal errors carry the numeric expected:actual contract.
      if (
        typeof code === "string" &&
        ["CG002", "CG003", "CG004"].includes(code) &&
        typeof databaseError?.detail === "string" &&
        /^\d+:\d+$/u.test(databaseError.detail)
      )
        Object.assign(failure, { detail: databaseError.detail });
      throw failure;
    }
  }

  /**
   * A failed connection stays failed. When the server ended the session with a fatal error (for
   * example FATAL 25P03, the idle-in-transaction timeout), its SQLSTATE is kept for error mapping.
   */
  private assertConnectionHealthy(unopened = false): void {
    if (!this.connectionFailed) return;
    const failure = unopened
      ? new PostgreSqlStatementRefused("PostgreSQL connection failed")
      : new Error("PostgreSQL connection failed");
    if (this.fatalCode !== undefined) Object.assign(failure, { code: this.fatalCode });
    throw failure;
  }

  async releaseRead(): Promise<void> {
    if (!this.readCommit) return;
    this.readCommit = false;
    await this.execute("COMMIT", []);
  }

  /** Release drains a pending read commit and rolls back abandoned work. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.connection;
      await this.releaseRead();
      this.releasing = !this.connectionFailed && !this.transactionOpen;
      if (this.transactionOpen)
        await playWait("databaseMs", () =>
          this.flights.send(this.client, [], "ROLLBACK", []),
        ).catch(() => undefined);
    } finally {
      try {
        await playStep("database close", async () => this.opened?.end());
      } catch {
        if (!this.releasing) this.connectionFailed = true;
      }
      this.assertConnectionHealthy();
    }
  }
}

/**
 * SQLSTATEs the server sends as it ends the session under a running query: the idle-in-transaction
 * timeout (25P03) and operator intervention (57P01 terminated, 57P02 crash, 57P03 cannot connect
 * now). The connection's own close can be seen first, so the code is kept from the query's error.
 */
const SESSION_ENDING = /^(?:25P03|57P0[1-3])$/u;
/** SQLSTATE 08001, sqlclient_unable_to_establish_sqlconnection: a connection that never opened. */
const UNABLE_TO_CONNECT = "08001";

/**
 * The SQLSTATE of an error the server sent. Only server errors carry a severity; a socket error such
 * as `EPIPE` (which the client can see before the server's FATAL message) has a code of the same shape
 * and is not a SQLSTATE.
 */
function sqlState(error: unknown): string | undefined {
  const { code, severity } = (error ?? {}) as { code?: unknown; severity?: unknown };
  return typeof severity === "string" && typeof code === "string" && /^[0-9A-Z]{5}$/u.test(code)
    ? code
    : undefined;
}

// A place turn may itself be part of a play call. Keep the physical client
// here so both scopes order their borrowers on the same connection.
const turn = new AsyncLocalStorage<
  { connectionString: string; client?: HyperdrivePostgreSqlClient } | undefined
>();
export const inPlaceSession = () => !!turn.getStore()?.client;
export function withPlaceSession<T>(connectionString: string, work: () => Promise<T>) {
  const serve = async (client: HyperdrivePostgreSqlClient) => {
    const session: { connectionString: string; client?: HyperdrivePostgreSqlClient } = {
      connectionString,
      client,
    };
    try {
      return await turn.run(session, work);
    } finally {
      delete session.client;
    }
  };
  const shared = sharedConnection(connectionString);
  return shared ? serve(shared) : openClient(connectionString, serve);
}

/**
 * Scope sockets to an invocation; no client or request authority survives in isolate state.
 */
const playing = new AsyncLocalStorage<
  | {
      connectionString: string;
      active: (() => boolean) | "media";
      client?: HyperdrivePostgreSqlClient;
    }
  | undefined
>();

export function outsidePlaySession<T>(work: () => T): T {
  return turn.run(undefined, () => playing.run(undefined, work));
}

export function withPlayConnection<T>(
  connectionString: string,
  work: () => Promise<T>,
  active: (() => boolean) | "media" = () => true,
): Promise<T> {
  const serve = async (client: HyperdrivePostgreSqlClient) => {
    const call: NonNullable<ReturnType<typeof playing.getStore>> = {
      connectionString,
      active,
      client,
    };
    try {
      return await playing.run(call, work);
    } finally {
      delete call.client;
    }
  };
  if (active !== "media") return openClient(connectionString, serve);
  const client = new HyperdrivePostgreSqlClient(connectionString);
  return serve(client).finally(() => closeAdmission(client));
}

// Admission uses independently committed statements. A failed session has
// already reported its query error to the route. Preserve its HTTP response.
function closeAdmission(client: HyperdrivePostgreSqlClient) {
  return client.close().catch(() => undefined);
}

export async function releaseMediaAdmission() {
  const call = playing.getStore();
  if (call?.active !== "media" || !call.client) return;
  const client = call.client;
  delete call.client;
  await closeAdmission(client);
}

export async function withHyperdrivePostgreSqlClient<T>(
  connectionString: string,
  operation: (client: PostgreSqlClient) => Promise<T>,
  lifetime?: "dedicated" | { readonly readOnly: true; readonly timeoutMs: number },
): Promise<T> {
  const shared = lifetime ? undefined : sharedConnection(connectionString);
  if (shared) return operation(shared.borrow());
  return openClient(
    connectionString,
    operation,
    typeof lifetime === "object" ? lifetime : undefined,
  );
}

function sharedConnection(connectionString: string) {
  const session = turn.getStore();
  if (session?.client && session.connectionString === connectionString) return session.client;
  const call = playing.getStore();
  if (
    call?.client &&
    (call.active === "media" || call.active()) &&
    call.connectionString === connectionString
  ) {
    return call.client;
  }
  return undefined;
}

async function openClient<T>(
  connectionString: string,
  operation: (client: HyperdrivePostgreSqlClient) => Promise<T>,
  bounds?: { readonly readOnly: true; readonly timeoutMs: number },
): Promise<T> {
  const client = new HyperdrivePostgreSqlClient(connectionString, bounds);
  let result: T;
  try {
    result = await operation(client);
  } catch (error) {
    // The operation's failure is the cause; a close failure on the same broken session must not
    // replace it (an idle-timeout session would otherwise surface as a bare connection failure).
    await client.close().catch(() => undefined);
    throw error;
  }
  await client.close();
  return result;
}

interface SetupStatement {
  text: string;
  values: string[];
}

function sendPrefix(connection: Connection, prefix: SetupStatement[]) {
  for (const statement of prefix) {
    connection.parse({ name: "", text: statement.text, types: [] }, true);
    connection.bind({ values: statement.values }, true);
    connection.describe({ type: "P" }, true);
    connection.execute({}, true);
  }
}

// pg's standard pipeline puts Sync after each query. BEGIN must share the first
// statement's Sync, or a refused BEGIN could let a write run in autocommit.
function submit(
  client: Client,
  prefix: SetupStatement[],
  text: string,
  values: readonly unknown[],
): Promise<QueryResult> {
  if (!prefix.length) return client.query(text, [...values]);
  return new Promise((resolve, reject) => {
    const config = { text, values: [...values], queryMode: "extended" };
    const query = new Query(config, (error, result) => {
      if (error) return reject(error);
      resolve(Array.isArray(result) ? result.at(-1) : result);
    });
    const submitLast = query.submit.bind(query);
    query.submit = (connection) => {
      sendPrefix(connection, prefix);
      return submitLast(connection);
    };
    client.query(query);
  });
}

/** Group same-turn submissions, including on Workers where the socket has no cork. */
class PostgreSqlFlights {
  private pending: Array<(complete?: () => void) => void> = [];
  private statements: string[] = [];
  send(
    client: Client,
    prefix: SetupStatement[],
    text: string,
    values: readonly unknown[],
  ): Promise<QueryResult> {
    return new Promise((resolve, reject) => {
      if (!this.pending.length) queueMicrotask(() => this.flush(client));
      for (const part of prefix) this.statements.push(part.text);
      this.statements.push(text);
      this.pending.push((complete) => {
        void submit(client, prefix, text, values).finally(complete).then(resolve, reject);
      });
    });
  }

  private flush(client: Client) {
    const submissions = this.pending;
    this.pending = [];
    const complete = databaseFlight(client, this.statements);
    this.statements = [];
    collectWrites(client, () => {
      for (const send of submissions) send(complete);
    });
  }
}

function collectWrites(client: Client, submit: () => void) {
  const stream = client.connection.stream;
  const write = stream.write;
  const chunks: Buffer[] = [];
  // pg submits synchronously on a connected pipeline. Only collect the driver's
  // serialized messages during submission, leaving TLS and startup untouched.
  stream.write = (chunk: Buffer) => {
    chunks.push(chunk);
    return true;
  };
  try {
    submit();
  } finally {
    stream.write = write;
    if (chunks.length) {
      try {
        stream.write(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks));
      } catch {
        stream.destroy(new Error("PostgreSQL write failed"));
      }
    }
  }
}
