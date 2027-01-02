import { setTimeout } from "node:timers/promises";
import { expect } from "vitest";

/** Decision: 500 ms without a message on any connection is a quiet wire; a local query takes under 10. */
const QUIET_MS = 500;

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
  trips: RoundTrip[],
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
      const [first = "", second = ""] = bytes.toString("utf8", typed + 4, end).split("\0");
      if (type === "startup" && onLogin) {
        const fields = bytes.toString("utf8", 8, end).split("\0");
        const user = fields.findIndex((key, index) => index % 2 === 0 && key === "user");
        onLogin(connection, user < 0 ? "" : (fields[user + 1] ?? ""));
      }
      if (type === "P") statement.set(connection, second);
      if (type === "Q") statement.set(connection, first);
      // A portal can execute twice before Sync. Count statements independently of trips.
      if (type === "Q" || type === "E")
        executions?.push({ connection, statement: statement.get(connection) ?? "" });
      if (type === "P" || type === "Q")
        trips.push({ connection, statement: type === "P" ? second : first });
      if (type === "Q" || type === "S") onSync?.();
      started.add(connection);
      bytes = bytes.subarray(end);
    }
    unread.set(connection, bytes);
  };
}

/** One fresh caller check followed by one act preparation. */
export const ONCE = {
  connections: 2,
  statements: [
    "SELECT clockgrove.check_caller($1,$2,$3,$4,$5,$6,$7,$8,$9) AS facts",
    "SELECT act.*, (SELECT jsonb_build_object( 'pack_id', pack_id, 'pack_version', pack_version, 'content_hash', content_hash, 'shop_quote_salt', shop_quote_salt) FROM clockgrove_birth.pack_installations WHERE act.tenant_member AND act.status IS NULL AND tenant_id=$1 AND world_id=$2) AS installation FROM clockgrove.prepare_world_act($1, $2, $3, $4, $5, $6, $7, $8::bytea, $9, $10, $11, NULL::text[]) AS act",
  ],
};

export async function quietWire(trips: readonly RoundTrip[]) {
  // The act before this one is answered while work its commit started still asks PostgreSQL.
  for (let seen = -1; seen !== trips.length; await setTimeout(QUIET_MS)) seen = trips.length;
}

/** What an act sent before the statement that writes it, and `apart` from the connection it is on. */
export async function before(
  trips: RoundTrip[],
  act: () => Promise<void>,
  writes: string,
  apart = false,
) {
  await quietWire(trips);
  trips.length = 0;
  await act();
  const write = trips.findIndex(({ statement }) => statement.includes(writes));
  expect(write).toBeGreaterThan(-1);
  const asked = trips
    .slice(0, write)
    .filter(({ connection }) => !apart || connection !== trips[write]?.connection);
  return {
    connections: new Set(asked.map(({ connection }) => connection)).size,
    statements: asked.map(({ statement }) => statement.replaceAll(/\s+/gu, " ").trim()),
  };
}
