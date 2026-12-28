import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
import type { RuntimeScope } from "./types.js";
import { worldAuthorization } from "./world-commands.js";

export type TurnChoices = { pictures: boolean; sound: boolean };

export function turnChoices(
  client: PostgreSqlClient,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  { pictures, sound }: Partial<TurnChoices>,
) {
  return withClientTransaction(client, { authorization: worldAuthorization(context) }, async () => {
    const key = [scope.tenantId, scope.worldId, scope.timelineId, context.principalId];
    // Concurrent changes to opposite switches must preserve each other.
    const { rows } =
      pictures === undefined && sound === undefined
        ? await client.query(
            `SELECT pictures,sound FROM clockgrove.turn_choices
          WHERE (tenant_id,world_id,timeline_id,principal_id)=($1,$2,$3,$4)`,
            key,
          )
        : await client.query(
            `INSERT INTO clockgrove.turn_choices AS saved
          (tenant_id,world_id,timeline_id,principal_id,pictures,sound)
          VALUES ($1,$2,$3,$4,coalesce($5,false),coalesce($6,false))
          ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE
          SET pictures=coalesce($5,saved.pictures),sound=coalesce($6,saved.sound)
          RETURNING pictures,sound`,
            [...key, pictures ?? null, sound ?? null],
          );
    return (rows[0] as TurnChoices | undefined) ?? { pictures: false, sound: false };
  });
}

export type TurnLook = {
  answer: { guestId: string; moves: number };
  openings: Record<string, boolean>;
  pendingDoor?: boolean;
};

/** Serialize comparisons on the player's preference row, including concurrent first looks. */
export function rememberLook(
  client: PostgreSqlClient,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  look: TurnLook,
  listening: boolean,
) {
  return withClientTransaction(client, { authorization: worldAuthorization(context) }, async () => {
    const key = [scope.tenantId, scope.worldId, scope.timelineId, context.principalId];
    const { rows } = await client.query(
      `INSERT INTO clockgrove.turn_choices (tenant_id,world_id,timeline_id,principal_id,pictures,sound,last_look)
       VALUES ($1,$2,$3,$4,false,false,$5)
       ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE SET last_look=excluded.last_look
       RETURNING old.last_look`,
      [...key, JSON.stringify(look)],
    );
    const { last_look: previous } = rows[0] as { last_look: TurnLook | null };
    if (!previous || previous.answer.guestId !== look.answer.guestId) return {};
    const door =
      previous.pendingDoor ||
      (previous.answer.moves === look.answer.moves &&
        Object.entries(look.openings).some(
          ([key, open]) => Object.hasOwn(previous.openings, key) && previous.openings[key] !== open,
        ));
    if (door && !listening)
      await client.query(
        `UPDATE clockgrove.turn_choices SET last_look=last_look || '{"pendingDoor":true}'::jsonb
       WHERE (tenant_id,world_id,timeline_id,principal_id)=($1,$2,$3,$4)`,
        key,
      );
    return { before: previous.answer, door };
  });
}
