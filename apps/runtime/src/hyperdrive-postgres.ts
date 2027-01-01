import { AsyncLocalStorage } from "node:async_hooks";
import { Socket } from "node:net";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { Client, type Connection, Query, type QueryResult } from "pg";
import { observeBudgets } from "./engine-telemetry.js";
import { bindPlayMetrics, playConnection, playFlight, playWait } from "./play-metrics.js";

type Continuation = Parameters<NonNullable<PostgreSqlClient["queryThen"]>>[2];

/**
 * pg's single-row portal flushes a result without Sync. Rebind the unnamed
 * statement at suspension, so the read lock lasts until the final Sync. Both
 * executions return one row. The first only obtains locks and reads inputs.
 */
function continuedQuery(
  client: Client,
  text: string,
  values: readonly unknown[],
  next: Continuation,
  commitRead: boolean,
) {
  return new Promise<{ rows: unknown[] }>((resolve, reject) => {
    let row: unknown;
    let cancelled = false;
    // Socket callbacks can run under the call that opened this connection.
    const countReplyFlight = bindPlayMetrics(playFlight);
    const query = new Query(text, [...values], (error) => {
      if (error) {
        cancelled = true;
        // A server error before suspension needs Sync to leave error recovery.
        if (portal.rows && sqlState(error)) {
          countReplyFlight(0);
          client.connection.sync();
        }
        reject(error);
      } else resolve({ rows: [row] });
    });
    query.on("row", (value) => {
      row = value;
    });
    const portal = Object.assign(query, {
      rows: 1,
      handlePortalSuspended(connection: Connection) {
        portal.rows = 0;
        const more = cancelled ? undefined : next(row);
        if (more) {
          countReplyFlight(1);
          Object.assign(portal, { values: [...more] });
          collectWrites(client, () => portal.submit(connection));
          return;
        }
        countReplyFlight(0);
        connection.sync();
      },
    });
    if (commitRead) {
      // The deferred COMMIT shares the portal's first write. Its CommandComplete
      // must not trigger pg's automatic Sync for a single-row portal.
      Object.assign(portal, {
        handleCommandComplete() {
          Reflect.deleteProperty(portal, "handleCommandComplete");
        },
      });
      const submitPortal = portal.submit.bind(portal);
      portal.submit = (connection) => {
        portal.submit = submitPortal;
        sendPrefix(connection, [{ text: "COMMIT", values: [] }]);
        return submitPortal(connection);
      };
    }
    playFlight(commitRead ? 2 : 1);
    collectWrites(client, () => client.query(portal));
  });
}

/** The connection never opened or PostgreSQL explicitly rejected the statement.
 * A broken connection after dispatch cannot establish this. */
export class PostgreSqlStatementRefused extends Error {}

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
    private readonly bounds?: { readonly timeoutMs: number },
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

  async queryThen(text: string, values: readonly unknown[], next: Continuation) {
    // Finish the read-only portal before propagating an application error.
    let failure: { error: unknown } | undefined;
    const result = await this.run(text, values, (row) => {
      try {
        return next(row);
      } catch (error) {
        failure = { error };
        return undefined;
      }
    });
    if (failure) throw failure.error;
    return result;
  }

  private async run(
    text: string,
    values: readonly unknown[],
    next?: Continuation,
  ): Promise<{ readonly rows: readonly unknown[] }> {
    if (this.closed) throw new Error("PostgreSQL operation client is closed");
    if (next && (this.setup || this.opening || (this.transactionOpen && !this.readCommit)))
      throw new Error("PostgreSQL continuation requires its own transaction");
    if (this.opening) await this.opening;
    const setup = this.setup;
    this.setup = undefined;
    const result = this.execute(text, values, setup, next);
    if (setup) this.opening = result;
    return result;
  }

  private async execute(
    text: string,
    values: readonly unknown[],
    setup?: SetupStatement[],
    next?: Continuation,
  ) {
    this.assertConnectionHealthy();
    let connected = false;
    try {
      playConnection(this);
      this.connection ??= playWait("databaseMs", () => this.client.connect()).catch(
        (error: unknown) => {
          this.connectionFailed = true;
          // The server's own refusal keeps its SQLSTATE (53300 too many connections, 28000 login
          // refused); any other failure to connect is 08001, unable to establish a connection.
          this.fatalCode ??= sqlState(error) ?? UNABLE_TO_CONNECT;
          throw new Error("PostgreSQL connection failed");
        },
      );
      await this.connection;
      connected = true;
      this.assertConnectionHealthy();
      // pg preserves serialized JSON strings and binary views without another serializer.
      if (next) {
        // withClientStatement holds exclusive ownership. pg forbids a suspended
        // portal in pipeline mode because later queries could consume its rows.
        const commitRead = this.readCommit;
        this.readCommit = false;
        Object.assign(this.client, { pipeline: false });
        try {
          const result = await playWait("databaseMs", () =>
            continuedQuery(this.client, text, values, next, commitRead),
          );
          this.transactionOpen = false;
          this.assertConnectionHealthy();
          return result;
        } finally {
          Object.assign(this.client, { pipeline: true });
        }
      }
      const prefix = setup ?? [];
      if (this.readCommit) {
        prefix.unshift({ text: "COMMIT", values: [] });
        this.readCommit = false;
      }
      if (setup) this.transactionOpen = true;
      const result = await playWait("databaseMs", () =>
        this.flights.send(this.client, prefix, text, values),
      );
      if (!setup && prefix.length) this.transactionOpen = false;
      // Any opening form (`BEGIN READ ONLY`, an isolation level) opens the transaction too.
      if (/^BEGIN\b/u.test(text.trim())) this.transactionOpen = true;
      if (/^(?:COMMIT|ROLLBACK)$/u.test(text.trim())) {
        this.transactionOpen = false;
        if (result.command === "COMMIT") {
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
        await this.opened?.end();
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

// Only sequential answer work may borrow the turn's client. Background work can
// overlap that work or continue after the caller stops waiting.
const turn = new AsyncLocalStorage<
  { connectionString: string; client?: PostgreSqlClient } | undefined
>();
export const inPlaceSession = () => !!turn.getStore()?.client;
export function withPlaceSession<T>(connectionString: string, work: () => Promise<T>) {
  return withHyperdrivePostgreSqlClient(connectionString, async (client) => {
    const session: { connectionString: string; client?: PostgreSqlClient } = {
      connectionString,
      client,
    };
    try {
      return await turn.run(session, work);
    } finally {
      delete session.client;
    }
  });
}

/**
 * Scope sockets to an invocation; no client or request authority survives in isolate state.
 */
const playing = new AsyncLocalStorage<
  | {
      connectionString: string;
      active: () => boolean;
      client?: PostgreSqlClient;
    }
  | undefined
>();

export function outsidePlaySession<T>(work: () => T): T {
  return turn.run(undefined, () => playing.run(undefined, work));
}

export function withPlayConnection<T>(
  connectionString: string,
  work: () => Promise<T>,
  active = () => true,
): Promise<T> {
  return openClient(connectionString, async (client) => {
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
  });
}

export async function withHyperdrivePostgreSqlClient<T>(
  connectionString: string,
  operation: (client: PostgreSqlClient) => Promise<T>,
  lifetime?: "dedicated",
): Promise<T> {
  const session = lifetime === "dedicated" ? undefined : turn.getStore();
  if (session?.client && session.connectionString === connectionString)
    return operation(session.client);
  const call = lifetime === "dedicated" ? undefined : playing.getStore();
  if (call?.client && call.active() && call.connectionString === connectionString) {
    return operation(call.client);
  }
  return openClient(connectionString, operation);
}

async function openClient<T>(
  connectionString: string,
  operation: (client: PostgreSqlClient) => Promise<T>,
): Promise<T> {
  const client = new HyperdrivePostgreSqlClient(connectionString);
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
  private pending: Array<() => void> = [];
  private statements = 0;
  send(
    client: Client,
    prefix: SetupStatement[],
    text: string,
    values: readonly unknown[],
  ): Promise<QueryResult> {
    return new Promise((resolve, reject) => {
      if (!this.pending.length) queueMicrotask(() => this.flush(client));
      this.statements += prefix.length + 1;
      this.pending.push(() => submit(client, prefix, text, values).then(resolve, reject));
    });
  }

  private flush(client: Client) {
    const submissions = this.pending;
    this.pending = [];
    playFlight(this.statements);
    this.statements = 0;
    collectWrites(client, () => {
      for (const send of submissions) send();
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
