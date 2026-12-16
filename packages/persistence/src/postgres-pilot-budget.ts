import type { ConversationParticipant, TurnFiber } from "@clockgrove/application";
import {
  joinsWorldCommandGroup,
  type PostgreSqlClient,
  withClientTransaction,
} from "./postgres-transaction.js";

/** Commit the measured route ceiling before dispatch, including before each fallback. */
export async function reservePilotModelCall(
  client: PostgreSqlClient,
  participant: ConversationParticipant,
  fiber: TurnFiber,
  ceilingMicrousd: number,
): Promise<boolean> {
  if (!Number.isSafeInteger(ceilingMicrousd) || ceilingMicrousd <= 0 || ceilingMicrousd > 50_000)
    return false;
  if (joinsWorldCommandGroup(client))
    throw new Error("a pilot model reservation must commit on its own client");
  return withClientTransaction(client, { authorization: participant }, async () => {
    const { tenantId, worldId, timelineId } = fiber.scope;
    const result = await client.query(
      "SELECT clockgrove.reserve_pilot_model_call($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS admitted",
      [
        tenantId,
        worldId,
        timelineId,
        fiber.sessionId,
        fiber.messageId,
        fiber.actorId,
        participant.personaId,
        fiber.runId,
        fiber.leaseEpoch,
        ceilingMicrousd,
      ],
    );
    return (result.rows[0] as { admitted: boolean } | undefined)?.admitted === true;
  });
}
