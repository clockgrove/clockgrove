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
  const tokens = query.split(/\s+/u).filter(Boolean);
  if (!tokens.length) return [];
  const lookup = async (words: string[]) => {
    const result = await client.query(
      "SELECT clockgrove.turn_exact_candidates($1,$2,$3::text[],$4::jsonb) AS candidates",
      [tenantId, sessionId, words, JSON.stringify(disclosure?.withhold ?? [])],
    );
    return (result.rows[0] as { candidates: Record<string, unknown>[] }).candidates;
  };
  // Punctuation may belong to an identifier or label. Only retry a complete miss.
  let candidates = await lookup(tokens);
  if (!candidates.length) {
    const stripped = tokens.map((token) => token.replace(/^[\p{P}]+|[\p{P}]+$/gu, ""));
    if (stripped.some((token, index) => token && token !== tokens[index]))
      candidates = await lookup(stripped.filter(Boolean));
  }
  return candidates.some((row) => row.withheld_by == null) ? candidates : [];
}
