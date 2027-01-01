import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

async function preferences(client: PostgreSqlClient, context: TrustedExecutionContext) {
  if (!context.worldId) throw new Error("Player preferences require a world");
  const { rows } = await client.query(
    'SELECT muted_id, persona_id, name FROM clockgrove.my_player_mutes($1,$2) ORDER BY persona_id COLLATE "C"',
    [context.tenantId, context.worldId],
  );
  return rows as readonly { muted_id: string; persona_id: string; name: string | null }[];
}

/** Principal ids whose words this listener has chosen to hide in this world. */
export function mutedPlayers(
  client: PostgreSqlClient,
  context: TrustedExecutionContext,
): Promise<ReadonlySet<string>> {
  return withClientTransaction(
    client,
    { authorization: context, begin: "BEGIN READ ONLY" },
    async () => new Set((await preferences(client, context)).map((row) => row.muted_id)),
  );
}

/** Apply a player's choice, if any, and return their private list for the runtime. */
export function playerMutes(
  client: PostgreSqlClient,
  context: TrustedExecutionContext,
  change?: { personId: string; muted: boolean },
) {
  return withClientTransaction(client, { authorization: context }, async () => {
    if (change) {
      const { rows } = await client.query(
        "SELECT clockgrove.set_player_mute($1,$2,$3,$4,$5) AS accepted",
        [context.tenantId, context.worldId, context.timelineId, change.personId, change.muted],
      );
      if (!(rows[0] as { accepted: boolean }).accepted) return undefined;
    }
    return (await preferences(client, context)).map(({ persona_id, name, muted_id }) => ({
      principalId: muted_id,
      id: persona_id,
      name,
    }));
  });
}
