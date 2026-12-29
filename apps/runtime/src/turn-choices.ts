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
  partitionId: string;
  doorSequence: string;
};

export type TurnAudio = "clip" | "radio" | undefined;

type SavedLook = {
  answer: TurnLook["answer"];
  doors: Record<string, string>;
  pendingDoor?: "clip" | "both";
};

/** Serialize comparisons on the player's preference row, including concurrent first looks. */
export function rememberLook(
  client: PostgreSqlClient,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  look: TurnLook,
  audio: TurnAudio,
) {
  return withClientTransaction(client, { authorization: worldAuthorization(context) }, async () => {
    const key = [scope.tenantId, scope.worldId, scope.timelineId, context.principalId];
    const { answer, partitionId, doorSequence } = look;
    const doors = doorSequence === "0" ? {} : { [partitionId]: doorSequence };
    const { rows } = await client.query(
      `INSERT INTO clockgrove.turn_choices (tenant_id,world_id,timeline_id,principal_id,pictures,sound,last_look)
       VALUES ($1,$2,$3,$4,false,false,$5)
       ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE SET last_look=excluded.last_look
       RETURNING old.last_look`,
      [...key, JSON.stringify({ answer, doors })],
    );
    const { last_look: previous } = rows[0] as { last_look: SavedLook | null };
    const prior = previous?.answer.guestId === answer.guestId ? previous : undefined;
    // A late read must never rewind a partition, even after a trip elsewhere.
    const positions = new Map(Object.entries(prior?.doors ?? {}));
    const fresh = BigInt(doorSequence) > BigInt(positions.get(partitionId) ?? "0");
    const door = !!prior?.pendingDoor || fresh;
    // A sighting first read on departure belongs to the old room's feed. Keep it
    // for the ordinary clip without replaying it on the destination's radio.
    const moved = prior && prior.answer.moves !== answer.moves;
    const radioDoor = prior?.pendingDoor === "both" || (fresh && !moved);
    if (fresh) positions.set(partitionId, doorSequence);
    const consumed = audio === "clip" || (audio === "radio" && radioDoor);
    const pendingDoor = door && !consumed ? (radioDoor ? "both" : "clip") : undefined;
    if (
      pendingDoor ||
      positions.size > 1 ||
      (positions.size && positions.get(partitionId) !== doorSequence)
    )
      await client.query(
        `UPDATE clockgrove.turn_choices SET last_look=$5
       WHERE (tenant_id,world_id,timeline_id,principal_id)=($1,$2,$3,$4)`,
        [...key, JSON.stringify({ answer, doors: Object.fromEntries(positions), pendingDoor })],
      );
    return { before: prior?.answer, door, radioDoor };
  });
}
