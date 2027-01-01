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
  const reading = pictures === undefined && sound === undefined;
  return withClientTransaction(
    client,
    { authorization: worldAuthorization(context), ...(reading && { begin: "BEGIN READ ONLY" }) },
    async () => {
      const key = [scope.tenantId, scope.worldId, scope.timelineId, context.principalId];
      // Concurrent changes to opposite switches must preserve each other.
      const { rows } = reading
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
    },
  );
}

export type TurnLook = {
  answer: { guestId: string; moves: number };
  partitionId: string;
  doorSequence: string;
  /** The things and people the answer told of. */
  ids?: readonly string[];
  /** Whether a picture was asked for, or the look a delivered one was compared with. */
  picture?: boolean | { shownSince: object };
};

export type TurnAudio = "clip" | "radio" | undefined;

type SavedLook = {
  answer: TurnLook["answer"];
  doors: Record<string, string>;
  pendingDoor?: "clip" | "both";
  /** The look the next picture compares with while one asked for since has not been shown. */
  before?: TurnLook["answer"];
  /** Every id shown so far, oldest first. Absent once there are too many to vouch for. */
  seen?: string[];
  /** How many of `seen` were shown by the time of `before`. */
  known?: number;
};

const MAX_SEEN = 512;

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
    const { answer, partitionId, doorSequence, ids = [], picture } = look;
    if (typeof picture === "object") {
      // A concurrent turn may have replaced this look. Move only the comparison it made.
      await client.query(
        `UPDATE clockgrove.turn_choices SET last_look=CASE WHEN last_look->'answer'=$5::jsonb
           THEN last_look-'before'-'known' ELSE jsonb_set(last_look,'{before}',$5::jsonb) END
         WHERE (tenant_id,world_id,timeline_id,principal_id)=($1,$2,$3,$4)
           AND (last_look->'answer'=$5::jsonb OR last_look->'before'=$6::jsonb)`,
        [...key, JSON.stringify(answer), JSON.stringify(picture.shownSince)],
      );
      return { before: undefined, seen: undefined, door: false, radioDoor: false };
    }
    const { rows } = await client.query(
      `INSERT INTO clockgrove.turn_choices AS saved
         (tenant_id,world_id,timeline_id,principal_id,pictures,sound)
       VALUES ($1,$2,$3,$4,false,false)
       ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE SET last_look=saved.last_look
       RETURNING last_look`,
      key,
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
    const shown = prior ? prior.seen : [];
    const seen = shown && [...new Set([...shown, ...ids])];
    const before = prior?.before ?? (picture ? prior?.answer : undefined);
    const known = prior?.before ? prior.known : shown?.length;
    const saved: SavedLook = {
      answer,
      doors: Object.fromEntries(positions),
      ...(pendingDoor && { pendingDoor }),
      ...(seen && seen.length <= MAX_SEEN && { seen }),
      ...(before && { before, ...(known !== undefined && { known }) }),
    };
    await client.query(
      `UPDATE clockgrove.turn_choices SET last_look=$5
       WHERE (tenant_id,world_id,timeline_id,principal_id)=($1,$2,$3,$4)`,
      [...key, JSON.stringify(saved)],
    );
    return {
      before: prior?.before ?? prior?.answer,
      seen: shown?.slice(0, known),
      door,
      radioDoor,
    };
  });
}
