import type { ActorDisclosure } from "@clockgrove/contracts";
import type { PostgreSqlClient } from "./postgres-transaction.js";

export async function exactMemoryRows(
  client: PostgreSqlClient,
  tenantId: string,
  sessionId: string,
  query: string,
  scopes: readonly string[],
  disclosure?: ActorDisclosure,
): Promise<Record<string, unknown>[]> {
  if (!scopes.includes("actor")) return [];
  // Preserve punctuation inside object ids, including dots and dashes.
  const tokens = query
    .split(/\s+/u)
    .map((token) => token.replace(/^[\p{P}]+|[\p{P}]+$/gu, ""))
    .filter(Boolean);
  if (!tokens.length) return [];
  const result = await client.query(
    "SELECT clockgrove.turn_exact_candidates($1,$2,$3::text[],$4::jsonb) AS candidates",
    [tenantId, sessionId, tokens, JSON.stringify(disclosure?.withhold ?? [])],
  );
  const { candidates } = result.rows[0] as { candidates: Record<string, unknown>[] };
  return candidates.some((row) => row.withheld_by == null) ? candidates : [];
}
