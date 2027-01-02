/** One statement, including each Parse sharing a Sync with other statements. */
export interface RoundTrip {
  readonly connection: number;
  readonly statement: string;
}

/**
 * Reads each connection's frontend messages (PostgreSQL protocol 3.0) as its chunks arrive.
 * See docs/adr/clockgrove-adr-test-session-reuse.md, "Counting statements".
 */
export function wire(
  trips: RoundTrip[] | undefined,
  onSync?: () => void,
  executions?: RoundTrip[],
  onLogin?: (connection: number, user: string) => void,
) {
  const unread = new Map<number, Buffer>();
  const started = new Set<number>();
  const statement = new Map<number, string>();

  return (connection: number, chunk: Buffer) => {
    let bytes = Buffer.concat([unread.get(connection) ?? Buffer.alloc(0), chunk]);
    for (;;) {
      // The startup message alone has no type before its length.
      const typed = started.has(connection) ? 1 : 0;
      if (bytes.length < typed + 4) break;
      const end = typed + bytes.readInt32BE(typed);
      if (bytes.length < end) break;
      const type = typed === 0 ? "startup" : String.fromCharCode(bytes[0] ?? 0);
      if (type === "startup" && onLogin) {
        const fields = bytes.toString("utf8", 8, end).split("\0");
        const user = fields.findIndex((key, index) => index % 2 === 0 && key === "user");
        onLogin(connection, user < 0 ? "" : (fields[user + 1] ?? ""));
      }
      // Counting command trips needs only message types. Never decode COPY payloads.
      if ((trips || executions) && (type === "P" || type === "Q")) {
        const fields = bytes.toString("utf8", typed + 4, end).split("\0");
        const sql = fields[type === "P" ? 1 : 0] ?? "";
        if (executions) statement.set(connection, sql);
        trips?.push({ connection, statement: sql });
      }
      // A portal can execute twice before Sync. Count statements independently of trips.
      if (type === "Q" || type === "E")
        executions?.push({ connection, statement: statement.get(connection) ?? "" });
      // COPY FROM waits for the copy-in response, then for completion after CopyDone.
      if (type === "Q" || type === "S" || type === "c") onSync?.();
      started.add(connection);
      bytes = bytes.subarray(end);
    }
    unread.set(connection, bytes);
  };
}
