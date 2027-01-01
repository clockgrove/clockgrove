import { Socket } from "node:net";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { Client, type Connection, Query } from "pg";
import { observeBudgets } from "./engine-telemetry.js";
import { playConnection, playStatement, playWait } from "./play-metrics.js";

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
) {
  return new Promise<{ rows: unknown[] }>((resolve, reject) => {
    let row: unknown;
    let cancelled = false;
    const query = new Query(text, [...values], (error) => {
      if (error) {
        cancelled = true;
        // A server error before suspension needs Sync to leave error recovery.
        if (portal.rows && sqlState(error)) client.connection.sync();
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
          playStatement();
          Object.assign(portal, { values: [...more] });
          portal.submit(connection);
          return;
        }
        connection.sync();
      },
    });
    client.query(portal);
  });
}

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
      client = new Client({ ...limits, connectionString });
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

  query(text: string, values: readonly unknown[] = []) {
    return this.execute(text, values);
  }

  async queryThen(text: string, values: readonly unknown[], next: Continuation) {
    // Finish the read-only portal before propagating an application error.
    let failure: { error: unknown } | undefined;
    const result = await this.execute(text, values, (row) => {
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

  private async execute(
    text: string,
    values: readonly unknown[],
    next?: Continuation,
  ): Promise<{ readonly rows: readonly unknown[] }> {
    if (this.closed) throw new Error("PostgreSQL operation client is closed");
    this.assertConnectionHealthy();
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
      this.assertConnectionHealthy();
      // pg preserves serialized JSON strings and binary views without another serializer.
      if (next) {
        const result = await playWait("statements", () =>
          continuedQuery(this.client, text, values, next),
        );
        this.assertConnectionHealthy();
        return result;
      }
      const result = await playWait("statements", () => this.client.query(text, [...values]));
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
      if (ending !== undefined && SESSION_ENDING.test(ending)) this.fatalCode ??= ending;
      this.assertConnectionHealthy();
      // Preserve SQLSTATE for journal conflict mapping without exposing driver details.
      const databaseError = error as { code?: unknown; detail?: unknown; where?: unknown } | null;
      const code = sqlState(error);
      const failure = new Error("PostgreSQL query failed");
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
  private assertConnectionHealthy(): void {
    if (!this.connectionFailed) return;
    const failure = new Error("PostgreSQL connection failed");
    if (this.fatalCode !== undefined) Object.assign(failure, { code: this.fatalCode });
    throw failure;
  }

  /**
   * One round trip on the open connection before release. Ending can discard a termination the
   * operation has not read yet: the Workers socket's close drops unread data, and pg ignores EPIPE
   * on a Unix socket while ending. A termination fails this query on every transport; one
   * seen without the server's error is classified as a connection failure. The server's refusal of
   * the query on a live session (25P02 after an error left the transaction aborted) keeps its code.
   */
  async confirm(): Promise<void> {
    if (this.connection === undefined) return;
    try {
      await this.query("SELECT 1");
    } catch (error) {
      const { code } = error as { code?: unknown };
      if (!this.connectionFailed && typeof code === "string" && !SESSION_ENDING.test(code))
        throw error;
      this.connectionFailed = true;
      this.fatalCode ??= CONNECTION_FAILURE;
      this.assertConnectionHealthy();
    }
  }

  /**
   * Releases the connection. A session that failed, or that the operation left inside a
   * transaction, still fails here. A clean one's end does not: every result was read before release,
   * and a termination the operation has not read is `confirm`'s to catch, which no transport's end
   * can do (the Workers socket's close drops unread data).
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.connection;
      this.releasing = !this.connectionFailed && !this.transactionOpen;
      if (this.transactionOpen)
        await playWait("statements", () => this.client.query("ROLLBACK")).catch(() => undefined);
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
/** SQLSTATE 08006, connection_failure: an open connection lost without the server's error. */
const CONNECTION_FAILURE = "08006";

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

/**
 * Scope sockets to an invocation; no client or request authority survives in isolate state. With
 * `confirm`, a successful operation also confirms its session before release.
 */
export async function withHyperdrivePostgreSqlClient<T>(
  connectionString: string,
  operation: (client: PostgreSqlClient) => Promise<T>,
  options: { readonly confirm?: boolean } = {},
): Promise<T> {
  const client = new HyperdrivePostgreSqlClient(connectionString);
  let result: T;
  try {
    result = await operation(client);
    if (options.confirm) await client.confirm();
  } catch (error) {
    // The operation's failure is the cause; a close failure on the same broken session must not
    // replace it (an idle-timeout session would otherwise surface as a bare connection failure).
    await client.close().catch(() => undefined);
    throw error;
  }
  await client.close();
  return result;
}
