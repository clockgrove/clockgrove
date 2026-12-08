import type { RuntimeAuthorizationContext, StoredCommandProposal } from "@clockgrove/application";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

/** The database matches the sealed model proposal to its actor, edition, audience and current grant. */
export function writeGuideTurn(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  turn: { readonly tenantId: string; readonly sessionId: string; readonly messageId: string },
  proposal: StoredCommandProposal,
): Promise<{ shareId: string } | null> {
  return withClientTransaction(client, { authorization }, async () => {
    const written = await client.query(
      "SELECT clockgrove.write_guide_turn($1,$2,$3,$4) AS result",
      [turn.tenantId, turn.sessionId, turn.messageId, JSON.stringify(proposal)],
    );
    return (written.rows[0] as { result: { shareId: string } | null }).result;
  });
}
