import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  authorizedRead,
  type PostgreSqlClient,
  withClientTransaction,
} from "@clockgrove/persistence";
import type { TurnChoices } from "./turn-radio.js";
import type { RuntimeScope } from "./types.js";
import { worldAuthorization } from "./world-commands.js";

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
  /** PostgreSQL epoch seconds from the joined read, including fractional digits. */
  observedAt?: string;
  answer: { guestId: string; moves: number };
  partitionId: string;
  doorSequence: string;
  /** The things and people the answer told of. */
  ids?: readonly string[];
  /** Whether a picture was asked for, or the look a delivered one was compared with. */
  picture?: boolean | "shown" | { shownSince: object };
};

export type TurnAudio = "clip" | "radio" | undefined;

export type SavedLook = {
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

/** A fresh picture compares with the look read alongside this turn's place. */
export function comparison(previous: SavedLook | null | undefined, guestId: string) {
  const prior = previous?.answer.guestId === guestId ? previous : undefined;
  const shown = prior ? prior.seen : [];
  return {
    before: prior?.before ?? prior?.answer,
    seen: shown?.slice(0, prior?.before ? prior.known : undefined),
  };
}

const MAX_SEEN = 512;

// Use the locked row for both the next pending cue and the cue returned to this turn.
// A sighting first read on departure belongs to the old room's feed, so only a clip can play it.
const doorSignals = `
  CROSS JOIN LATERAL (
    SELECT $7::text::numeric > coalesce((prior->'doors'->>$6::text)::numeric,0) AS fresh
  ) position
  CROSS JOIN LATERAL (
    SELECT fresh OR coalesce(prior ? 'pendingDoor',false) AS door,
      coalesce(prior->>'pendingDoor'='both',false) OR
        (fresh AND (prior IS NULL OR prior->'answer'->'moves'=$5::jsonb->'moves')) AS radio
  ) cues`;

const priorLook = (row: string) =>
  `SELECT CASE WHEN ${row}->'answer'->'guestId'=$5::jsonb->'guestId' THEN ${row} END AS prior`;

/** Serialize comparisons on the player's preference row, including concurrent first looks. */
export async function rememberLook(
  client: PostgreSqlClient,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  look: TurnLook,
  audio: TurnAudio,
) {
  const key = [scope.tenantId, scope.worldId, scope.timelineId, context.principalId];
  const { answer, partitionId, doorSequence, ids = [], picture } = look;
  const authorization = worldAuthorization(context);
  const caller = "SELECT caller.tenant=$1 AS allowed";
  if (typeof picture === "object") {
    // A concurrent turn may have replaced this look. Move only the comparison it made.
    await authorizedRead(
      client,
      authorization,
      caller,
      [...key, JSON.stringify(answer), JSON.stringify(picture.shownSince), JSON.stringify(ids)],
      (
        read,
      ) => `UPDATE clockgrove.turn_choices SET last_look=CASE WHEN last_look->'answer'=$5::jsonb
         THEN last_look-'before'-'known'
         ELSE last_look || jsonb_build_object('before',$5::jsonb,'known',greatest(
           (last_look->>'known')::int,
           (SELECT max(ord) FROM jsonb_array_elements_text(last_look->'seen')
              WITH ORDINALITY sightings(id,ord) WHERE $7::jsonb ? id))) END
       WHERE (${read}) AND (tenant_id,world_id,timeline_id,principal_id)=($1,$2,$3,$4)
         AND (last_look->'answer'=$5::jsonb OR last_look->'before'=$6::jsonb)`,
    );
    return { before: undefined, seen: undefined, door: false, radioDoor: false };
  }
  const { rows } = await authorizedRead(
    client,
    authorization,
    caller,
    [
      ...key,
      JSON.stringify(answer),
      partitionId,
      doorSequence,
      JSON.stringify(ids),
      picture === true,
      audio ?? "",
      picture === "shown",
      look.observedAt ?? null,
    ],
    (read) => `, remembered AS (
      INSERT INTO clockgrove.turn_choices AS saved
        (tenant_id,world_id,timeline_id,principal_id,pictures,sound,last_look)
      SELECT $1,$2,$3,$4,false,false,(${nextLook("NULL::jsonb")})
      FROM (${read}) authority WHERE allowed
      ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE
        SET last_look=(${nextLook("saved.last_look")})
      RETURNING OLD.last_look
    )
    SELECT prior, door, radio FROM remembered
    CROSS JOIN LATERAL (${priorLook("remembered.last_look")}) previous
    ${doorSignals}`,
  );
  const { prior, door, radio } = rows[0] as {
    prior: SavedLook | null;
    door: boolean;
    radio: boolean;
  };
  return {
    ...comparison(prior, answer.guestId),
    door,
    radioDoor: radio,
  };
}

function nextLook(row: string) {
  // Render completion order can differ from observation order. A late turn
  // still contributes sightings and consumes its cue, but cannot rewind the view.
  return `SELECT CASE WHEN stale AND prior IS NULL THEN ${row} ELSE json_object(
      'observedAt' VALUE CASE WHEN stale THEN prior->>'observedAt' ELSE observed END,
      'answer' VALUE CASE WHEN stale THEN prior->'answer' ELSE $5::jsonb END,
      'doors' VALUE coalesce(prior->'doors','{}'::jsonb) ||
        CASE WHEN fresh THEN jsonb_build_object($6::text,$7::text) ELSE '{}'::jsonb END,
      'pendingDoor' VALUE CASE WHEN door AND $10 <> 'clip' AND NOT ($10='radio' AND radio)
        THEN CASE WHEN radio THEN 'both' ELSE 'clip' END END,
      'seen' VALUE CASE WHEN prior IS NULL OR prior ? 'seen' THEN (
        SELECT CASE WHEN count(*) <= ${MAX_SEEN} THEN coalesce(jsonb_agg(id ORDER BY first_seen),'[]'::jsonb) END
        FROM (
          SELECT id,min(ord) AS first_seen
          FROM jsonb_array_elements(coalesce(prior->'seen','[]'::jsonb) || $8::jsonb)
            WITH ORDINALITY AS sightings(id,ord)
          GROUP BY id
        ) unique_ids
      ) END,
      'before' VALUE CASE WHEN stale THEN prior->'before' WHEN NOT $11 THEN coalesce(prior->'before',CASE WHEN $9 THEN prior->'answer' END) END,
      'known' VALUE CASE WHEN stale THEN prior->'known' WHEN $11 THEN NULL WHEN prior ? 'before' THEN prior->'known'
        WHEN $9 THEN to_jsonb(jsonb_array_length(prior->'seen')) END
      ABSENT ON NULL RETURNING jsonb
    ) END
    FROM (${priorLook(row)}) previous
    CROSS JOIN LATERAL (SELECT coalesce($12::text,extract(epoch FROM statement_timestamp())::text) AS observed) observation
    CROSS JOIN LATERAL (SELECT (${row}->>'observedAt')::numeric > observed::numeric AS stale) ordering
    ${doorSignals}`;
}
