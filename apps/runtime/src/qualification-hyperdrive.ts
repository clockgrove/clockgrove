import type { PostgreSqlClient } from "@clockgrove/persistence";

type WithClient = <T>(operation: (client: PostgreSqlClient) => Promise<T>) => Promise<T>;

async function interrupt(withClient: WithClient): Promise<string> {
  let xid: string | undefined;
  try {
    await withClient(async (client) => {
      await client.query("BEGIN");
      // Only this transaction expires. Give the server two timeout intervals plus 50 ms
      // for delivery, keeping the interruption well below the fixture request deadline.
      await client.query("SET LOCAL idle_in_transaction_session_timeout = '100ms'");
      const { rows } = await client.query("SELECT pg_current_xact_id()::text AS xid");
      const transaction = (rows[0] as { xid?: unknown })?.xid;
      if (typeof transaction !== "string" || !/^\d+$/u.test(transaction))
        throw new Error("Missing transaction identity");
      xid = transaction;
      await new Promise((resolve) => setTimeout(resolve, 250));
      await client.query("SELECT 1");
    });
  } catch (error) {
    // A direct socket can close before the server's FATAL 25P03 reaches the client. Through
    // Hyperdrive the next query fails instead, with 25P03 or, on staging, 08006 (connection
    // failure). Either way the pool check below proves the server aborted the transaction.
    const code = (error as { code?: unknown }).code;
    if (
      xid &&
      error instanceof Error &&
      (error.message === "PostgreSQL connection failed" || code === "25P03" || code === "08006")
    )
      return xid;
    throw error;
  }
  throw new Error("Expected an interrupted database session");
}

export async function qualifyHyperdrive(withClient: WithClient, staging: boolean) {
  const xid = await interrupt(withClient);
  const backends = new Set<number>();
  let latencyMs = 0;
  // Six independent client lifetimes bound the search for a reusable pool member.
  for (let attempt = 0; attempt < 6; attempt++) {
    const started = performance.now();
    const pid = await withClient(async (client) => {
      // Read inside a transaction so a cached SELECT cannot masquerade as backend reuse.
      await client.query("BEGIN READ ONLY");
      const { rows } = await client.query(
        "SELECT pg_backend_pid() AS pid, pg_xact_status($1::xid8) AS status",
        [xid],
      );
      const row = rows[0] as { pid?: unknown; status?: unknown } | undefined;
      if (
        row?.status !== "aborted" ||
        typeof row.pid !== "number" ||
        !Number.isSafeInteger(row.pid) ||
        row.pid <= 0
      )
        throw new Error("Database interruption recovery unverified");
      await client.query("COMMIT");
      return row.pid;
    });
    if (attempt === 0) latencyMs = performance.now() - started;
    if (!staging || backends.has(pid))
      return { latencyMs, poolReuse: staging ? true : "hosted only", interrupted: true } as const;
    backends.add(pid);
  }
  throw new Error("Database pool reuse unobserved");
}
