import {
  AuthorizationRefusedError,
  type BringingItem,
  type BroughtThing,
  decodeGameTable,
  decodeVisitorHearing,
  decodeVisitorSpeech,
  decodeVisitorTransition,
  type GameTable,
  type InstalledVisitorPolicy,
  MEDIA_ITEM_ID,
  type RuntimeAuthorizationContext,
  VISITOR_REFEREE,
  VISITOR_REPLY,
  VISITOR_WITHDRAW,
  VISITOR_WRITE,
  type VisitorBody,
  type VisitorIdentity,
  visitorCommandGrant,
  visitorSoundChanges,
  type WorldPartitionScope,
} from "@clockgrove/application";
import {
  decodeOpaqueId,
  type SpaceId,
  type WorldMembershipId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

interface VisitorScope extends WorldPartitionScope {
  readonly spaceId: SpaceId;
  readonly personaId: WorldPersonaId;
  readonly worldMembershipId: WorldMembershipId;
  /** Invited only to watch (issue 2165): their reads need the right to observe, not to act. */
  readonly watching?: boolean;
}

type Route = WorldPartitionScope & { readonly spaceId: SpaceId };
type Cut = { parent: string; sequence: string };

export async function parentCut(client: PostgreSqlClient, scope: Route, required = true) {
  const { rows } = await client.query(
    `SELECT parent_timeline_id AS parent, head_sequence::text AS sequence
       FROM clockgrove.public_graph_fork_cut($1,$2,$3) WHERE partition_id=$4`,
    [scope.tenantId, scope.worldId, scope.timelineId, scope.partitionId],
  );
  if (!required && rows.length === 0) return undefined;
  const cut = rows[0] as Cut | undefined;
  if (!cut?.parent || !cut.sequence || rows.length !== 1)
    throw new Error("missing visitor fork cut");
  return cut;
}

/** The right a visitor's reads need: a watcher holds only the right to observe. */
const readGrant = (scope: VisitorScope) =>
  scope.watching ? "runtime:world-observe" : "runtime:world-command";

export const lineage = `FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND partition_id=$4
      AND space_id=$5 AND (timeline_id=$3 OR (timeline_id=$6 AND partition_sequence<=$7))`;

const speakerHistory = `SELECT partition_sequence::text AS sequence, payload, payload_hash AS "payloadHash" ${lineage}
      AND principal_id=clockgrove.runtime_principal_id()
      AND attribution->>'worldMembershipId'=$8 AND attribution->>'personaId'=$9`;

function visitorValues(scope: VisitorScope) {
  return [
    scope.tenantId,
    scope.worldId,
    scope.timelineId,
    scope.partitionId,
    scope.spaceId,
    scope.worldMembershipId,
    scope.personaId,
  ];
}

function historyValues(scope: VisitorScope, cut?: Cut) {
  const values = visitorValues(scope);
  return [...values.slice(0, 5), cut?.parent ?? null, cut?.sequence ?? null, ...values.slice(5)];
}

/** Refuses a caller who may not visit `scope`. */
export async function authorizeVisitor(
  client: PostgreSqlClient,
  scope: VisitorScope,
  roles?: readonly string[],
  type = "visitor.join",
) {
  const values = visitorValues(scope);
  const result = await client.query(
    `SELECT kind FROM clockgrove.timelines WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND clockgrove.visitor_authorized($1,$2,$3,$4,$5,$6,$7,$8,NULL,$9)`,
    [...values, roles ?? null, scope.watching ? readGrant(scope) : visitorCommandGrant(type)],
  );
  if (result.rows.length !== 1)
    throw new AuthorizationRefusedError("You do not have permission to visit this world.");
  const cut =
    (result.rows[0] as { kind: string }).kind === "branch"
      ? await parentCut(client, scope)
      : undefined;
  return {
    values: historyValues(scope, cut),
    cut,
  };
}

/** ID order that no database collation changes, so a place's memory keeps the order its rows give. */
export function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export const heldObject =
  "coalesce(events.payload#>>'{action,objectId}',events.payload->>'objectId')";

/**
 * Nothing withdrawn from this timeline, or from the one it branched from, is held or shown, at any
 * moment asked for: a deleted thing is gone from its past too. An archived branch, which can record no
 * withdrawal, shows nothing the world forgot.
 */
export const notWithdrawn = ({ timelineId }: Route, object: string) => ` AND NOT EXISTS (
   SELECT 1 FROM clockgrove.events AS gone WHERE gone.tenant_id=$1 AND gone.world_id=$2
      AND gone.timeline_id IN ($3,$6) AND gone.event_type='visitor.withdrawn'
      AND gone.payload->>'objectId'=${object})${
        isBranch(timelineId)
          ? ` AND coalesce(${object},'')<>ALL(ARRAY(SELECT clockgrove.forgotten_on_archive($1,$2,$3)))`
          : ""
      }`;

/** Only a branch is ever archived, so a live timeline's reads never ask. */
const isBranch = (timelineId: string) => timelineId.startsWith("branch:");

/**
 * The things withdrawn from this timeline, or from the one it branched from, and those an archived
 * branch can no longer withdraw, so no past shows them.
 */
export async function withdrawnThings(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId">,
): Promise<ReadonlySet<string>> {
  const { rows } = await withClientTransaction(client, { authorization }, () =>
    client.query(
      `SELECT payload->>'objectId' AS id FROM clockgrove.events
        WHERE tenant_id=$1 AND world_id=$2 AND event_type='visitor.withdrawn'
          AND (timeline_id=$3 OR timeline_id=(SELECT parent_timeline_id FROM clockgrove.timelines
            WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3))
       ${isBranch(scope.timelineId) ? "UNION SELECT clockgrove.forgotten_on_archive($1,$2,$3)" : ""}`,
      [scope.tenantId, scope.worldId, scope.timelineId],
    ),
  );
  return new Set((rows as { id: string }[]).map(({ id }) => id));
}

/** The brought thing a withdrawal names, if it names one. */
export function namedThing(payload: unknown): string | undefined {
  const thing = (payload as { thing?: unknown } | null)?.thing;
  return typeof thing === "string" ? thing : undefined;
}

/** The things brought into this partition's lineage: their ids and kinds, never their words. */
async function readBrought(
  client: PostgreSqlClient,
  scope: Route,
  cut: Cut | undefined,
  through?: bigint,
): Promise<BroughtThing[]> {
  const { rows } = await client.query(
    `SELECT payload->>'objectId' AS "objectId",payload->>'mediaId' AS "mediaId",
       payload->>'mediaKind' AS "mediaKind",payload->>'personaId' AS "personaId"
     ${lineage} AND event_type='visitor.brought' AND ($8::bigint IS NULL OR partition_sequence<=$8)
       ${notWithdrawn(scope, "events.payload->>'objectId'")}
     ORDER BY partition_sequence`,
    [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.partitionId,
      scope.spaceId,
      cut?.parent ?? null,
      cut?.sequence ?? null,
      through?.toString() ?? null,
    ],
  );
  return (
    rows as { objectId: string; mediaId: string; mediaKind: string; personaId: string }[]
  ).map((row) => ({
    objectId: decodeOpaqueId(row.objectId, "ObjectId"),
    personaId: decodeOpaqueId(row.personaId, "WorldPersonaId"),
    mediaId: row.mediaId,
    mediaKind: row.mediaKind === "sound" ? "sound" : "photo",
  }));
}

/** What is written on this lineage's brought things, and which of them answer one still in the world. */
async function readMarks(client: PostgreSqlClient, scope: Route, cut: Cut | undefined) {
  const { rows } = await client.query(
    `SELECT payload->>'objectId' AS thing,count(*) FILTER (WHERE event_type='visitor.written')::int AS written,
       bool_or(event_type='visitor.replied'${notWithdrawn(scope, "events.payload->>'answers'")}) AS answering
     ${lineage} AND event_type IN ('visitor.written','visitor.replied') GROUP BY 1`,
    [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.partitionId,
      scope.spaceId,
      cut?.parent ?? null,
      cut?.sequence ?? null,
    ],
  );
  const marked = rows as { thing: string; written: number; answering: boolean }[];
  return {
    written: new Map(marked.map(({ thing, written }) => [thing, written])),
    answering: new Set(marked.flatMap(({ thing, answering }) => (answering ? [thing] : []))),
  };
}

/**
 * Keeps a writing's checked words under `writing` for the command that puts them on a thing; false
 * when that command already holds other words. The journal carries the id alone.
 */
export async function holdMediaWriting(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Pick<Route, "tenantId" | "worldId">,
  writing: string,
  words: string,
): Promise<boolean> {
  const { rows } = await withClientTransaction(client, { authorization }, () =>
    client.query("SELECT clockgrove.hold_media_writing($1,$2,$3,$4) AS held", [
      scope.tenantId,
      scope.worldId,
      writing,
      words,
    ]),
  );
  return (rows[0] as { held: boolean }).held;
}

/** The caller's own words held under `writing`; undefined once they are on a thing or let go. */
export async function heldWords(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Pick<Route, "tenantId" | "worldId">,
  writing: string,
): Promise<string | undefined> {
  const { rows } = await withClientTransaction(client, { authorization }, () =>
    client.query("SELECT clockgrove.held_media_writing($1,$2,$3) AS words", [
      scope.tenantId,
      scope.worldId,
      writing,
    ]),
  );
  return (rows[0] as { words: string | null }).words ?? undefined;
}

/** Lets go of the words of a command that was refused; words already on a thing stay. */
export async function dropMediaWriting(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Pick<Route, "tenantId" | "worldId">,
  writing: string,
): Promise<void> {
  await withClientTransaction(client, { authorization }, () =>
    client.query("SELECT clockgrove.drop_media_writing($1,$2,$3)", [
      scope.tenantId,
      scope.worldId,
      writing,
    ]),
  );
}

/** The key a desk item's writes lock, of a tenant ($1), world ($2) and item ($3). */
export const MEDIA_ITEM_LOCK =
  "hashtextextended('media_desk_items' || '/' || $1 || '/' || $2 || '/' || $3, 1926)";

/**
 * The caller's own desk item a bring names, kept or reduced to its words: its kind and the SHA-256
 * of its words, computed in the database so the words never reach the command. The table's policy
 * shows each sender only their own items.
 */
export async function readBringingItem(
  client: PostgreSqlClient,
  scope: Pick<Route, "tenantId" | "worldId">,
  item: string,
): Promise<BringingItem | undefined> {
  // An item is erased under this lock, so it is brought first or not at all.
  await client.query(`SELECT pg_advisory_xact_lock_shared(${MEDIA_ITEM_LOCK})`, [
    scope.tenantId,
    scope.worldId,
    item,
  ]);
  const { rows } = await client.query(
    `SELECT kind,encode(sha256(convert_to(words,'UTF8')),'hex') AS "wordsSha256"
       FROM clockgrove.media_desk_items WHERE tenant_id=$1 AND world_id=$2 AND item_id=$3
       AND state IN ('kept','words') AND principal_id=clockgrove.runtime_principal_id()`,
    [scope.tenantId, scope.worldId, item],
  );
  const row = rows[0] as { kind: "photo" | "sound"; wordsSha256: string } | undefined;
  return row && { item, kind: row.kind, wordsSha256: row.wordsSha256 };
}

/** The most recently passed items a player's words may bring in. */
const PASSED_LIMIT = 8;

/** The photos and recordings the caller passed at the media desk and can still bring, newest first. */
export function passedAtDesk(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  { tenantId, worldId }: Pick<Route, "tenantId" | "worldId">,
): Promise<readonly { readonly item: string; readonly kind: "photo" | "sound" }[]> {
  return withClientTransaction(client, { authorization }, async () => {
    const { rows } = await client.query(
      `SELECT item_id AS item,kind FROM clockgrove.media_desk_items
        WHERE tenant_id=$1 AND world_id=$2 AND state IN ('kept','words')
          AND principal_id=clockgrove.runtime_principal_id()
        ORDER BY recorded_at DESC,item_id LIMIT ${PASSED_LIMIT}`,
      [tenantId, worldId],
    );
    return rows as { item: string; kind: "photo" | "sound" }[];
  });
}

/**
 * The words of the brought photo or recording a `visitor.media` event showed, read from their own
 * erasable row for a caller who stood in the room where it was played; undefined once they were erased.
 */
export function broughtMediaWords(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId">,
  eventId: string,
): Promise<string | undefined> {
  return withClientTransaction(client, { authorization }, async () => {
    const { rows } = await client.query(
      "SELECT clockgrove.brought_media_words($1,$2,$3,$4) AS words",
      [scope.tenantId, scope.worldId, scope.timelineId, eventId],
    );
    return (rows[0] as { words: string | null } | undefined)?.words ?? undefined;
  });
}

/** A brought thing its caller may delete: they brought it, or own the world. */
export interface DeletableMedia {
  readonly item: string;
  readonly thing: string;
  /** Whose item it is, as the desk knows them. */
  readonly sender: string;
  /** Its file or words are still kept. */
  readonly held: boolean;
  /** It stands in the place asked about, not withdrawn. */
  readonly here: boolean;
  /** It still stands where it was brought, in another place or timeline. */
  readonly elsewhere: boolean;
  /** As whom the caller deletes it; null when they brought it but may no longer delete it. */
  readonly deletesAs: "bringer" | "owner" | null;
}

/** Where a caller asks to delete a brought thing. */
export type MediaDeletionScope = Pick<Route, "tenantId" | "worldId" | "timelineId" | "spaceId">;

/** The brought thing `key` names, by its own id or its desk item's; undefined for anyone else. */
export function deletableMedia(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: MediaDeletionScope,
  key: string,
): Promise<DeletableMedia | undefined> {
  return withClientTransaction(client, { authorization }, () =>
    readDeletable(client, authorization, scope, key),
  );
}

const deletionValues = (
  { claimsOwner }: RuntimeAuthorizationContext,
  scope: MediaDeletionScope,
  key: string,
) => [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, key, claimsOwner === true];

/** The one rule of who may delete a brought thing, for the lookup and the withdrawal's commit. */
async function readDeletable(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: MediaDeletionScope,
  key: string,
) {
  const { rows } = await client.query(
    `SELECT item, thing, sender, held, here, elsewhere, deletes_as AS "deletesAs"
       FROM clockgrove.deletable_brought_media($1,$2,$3,$4,$5,$6)`,
    deletionValues(authorization, scope, key),
  );
  return rows[0] as DeletableMedia | undefined;
}

/**
 * Begins the deletion of `item`, before the desk is asked to erase it; false when its caller may not
 * delete the thing it became. Once begun, its caller completes it, also if they may no longer delete.
 */
export function beginMediaDeletion(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: MediaDeletionScope,
  item: string,
): Promise<boolean> {
  return withClientTransaction(client, { authorization }, async () => {
    const { rows } = await client.query(
      "SELECT clockgrove.begin_media_deletion($1,$2,$3,$4,$5,$6) AS begun",
      deletionValues(authorization, scope, item),
    );
    return (rows[0] as { begun: boolean }).begun;
  });
}

/**
 * Forgets an item whose deletion its caller has begun, in their open transaction, under the lock a
 * bring of it shares, so the thing it became is found even if it was brought just now: the words,
 * characters' memories of it and the prompts that quoted it. Answers with that thing, if there is
 * one, and the storage keys of erased artifacts still in the bucket. Throws, forgetting nothing, when
 * the item was brought and its caller never began to delete it.
 */
export async function forgetBroughtMedia(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: MediaDeletionScope,
  item: string,
): Promise<{ readonly brought?: DeletableMedia; readonly stored: readonly string[] }> {
  const key = [scope.tenantId, scope.worldId, item];
  await client.query(`SELECT pg_advisory_xact_lock(${MEDIA_ITEM_LOCK})`, key);
  const { rows } = await client.query(
    "SELECT storage_key AS key FROM clockgrove.forget_brought_media($1,$2,$3)",
    key,
  );
  const brought = await readDeletable(client, authorization, scope, item);
  return { ...(brought && { brought }), stored: (rows as { key: string }[]).map(({ key }) => key) };
}

/**
 * The scheduled sweep of what a forgetting's running turns stored late, in any world. Answers with
 * the storage keys of erased artifacts still in the bucket, at most 100.
 */
export async function sweepForgottenMedia(client: PostgreSqlClient): Promise<readonly string[]> {
  const { rows } = await withClientTransaction(client, {}, () =>
    client.query("SELECT storage_key AS key FROM clockgrove.sweep_forgotten_media()"),
  );
  return (rows as { key: string }[]).map(({ key }) => key);
}

/** Records that erased artifacts' objects are gone from the bucket, so no sweep asks for them again. */
export async function erasedObjectsDeleted(
  client: PostgreSqlClient,
  keys: readonly string[],
): Promise<void> {
  await client.query("SELECT clockgrove.erased_objects_deleted($1)", [keys]);
}

/** Restrict the temporary evidence ceiling to a trusted query in the visitor transaction. */
export async function withVisitorEvidence<T>(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  query: () => Promise<T>,
) {
  const setCeiling = "SELECT set_config('app.privacy_ceiling', $1, true)";
  await client.query(setCeiling, [
    JSON.stringify({ version: 1, allowedCategories: ["public_scene", "operator_evidence"] }),
  ]);
  // A failed query propagates to transaction rollback, which discards the local setting.
  const result = await query();
  await client.query(setCeiling, [JSON.stringify(authorization.privacyCeiling)]);
  return result;
}

<<<<<<< 9f7ddb20b670468a12bd1ecf0edac317ffdfe198
type HistoryValues = ReturnType<typeof historyValues>;
type SenseChange = (
  sequence: bigint,
  senses: ReturnType<typeof replayVisitorSenses>["senses"],
) => void;
type HearingChange = (
  sequence: bigint,
  simulationTime: bigint,
  change: ReturnType<typeof visitorSoundChanges>[number],
  spaceId: SpaceId,
  /** The pack's own id of the sound, which no player is shown. */
  soundId: string,
  /** The exit it was heard through then, where the journal recorded one. */
  exit: string | undefined,
) => void;
type SenseRow = Parameters<typeof replayVisitorSenses>[1][number] & {
  sequence: string;
  simulationTime: string;
};

const senseRow = `SELECT partition_sequence::text AS sequence, simulation_time::text AS "simulationTime",
              schema_version AS "schemaVersion", event_id AS "eventId", command_id AS "commandId",
              event_type AS type, privacy_class AS "privacyClass", attribution, payload,
              payload_hash AS "payloadHash"`;

async function readSenses(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope | undefined,
  values: HistoryValues,
  through?: bigint,
  onChange?: SenseChange,
  onHearing?: HearingChange,
) {
  const { rows } = await withVisitorEvidence(client, authorization, () =>
    client.query(
      `${senseRow} ${lineage} AND event_type IN ('VisitorTransition','visitor.sense','visitor.hearing')
       AND CASE WHEN $10::bigint IS NOT NULL THEN partition_sequence<=$10
                ELSE (event_type='visitor.sense' AND payload->>'kind'='light-changed')
                  OR (event_type IN ('VisitorTransition','visitor.sense')
                      AND principal_id=clockgrove.runtime_principal_id()
                      AND attribution->>'worldMembershipId'=$8 AND attribution->>'personaId'=$9)
           END
       ORDER BY partition_sequence`,
      [...values, through?.toString() ?? null],
    ),
  );
  const visitor = scope && { ...scope, principalId: authorization.principalId };
  const replay = replayVisitorSenses(visitor, rows as SenseRow[], (row, senses) =>
    onChange?.(BigInt(row.sequence), senses),
  );
  const soundChanges = visitor ? visitorSoundChanges(replay, visitor) : [];
  if (onHearing && soundChanges.length) {
    const personal = new Map(soundChanges.map((change) => [change.eventId, change]));
    const positions = new Map(
      (rows as SenseRow[])
        .filter((row) => personal.has(row.eventId))
        .map((row) => [row.eventId, row]),
    );
    for (const { eventId, spaceId, soundId, exit } of replay.hearings) {
      const change = personal.get(eventId);
      const row = positions.get(eventId);
      if (change && row)
        onHearing(BigInt(row.sequence), BigInt(row.simulationTime), change, spaceId, soundId, exit);
    }
  }
  return { senses: replay.senses, soundChanges };
}

/** Replay personal memory, shared flames and listener-only changes at the hydrated journal cut. */
export function currentVisitorSenses(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  through: bigint,
  onChange?: SenseChange,
  onHearing?: HearingChange,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { values } = await authorizeReader(client, authorization, scope);
    return readSenses(client, authorization, scope, values, through, onChange, onHearing);
  });
}

/**
 * `currentVisitorSenses` for a member who is away, which the world itself reads to learn whether there is
 * news for them (issue 2086). Only a system context that names that member and may see the public scene
 * has it, and only while the database finds their own membership in force with the right to observe.
 */
export function absentVisitorSenses(...asked: Parameters<typeof currentVisitorSenses>) {
  const [client, authorization, scope, through, onChange, onHearing] = asked;
  return withClientTransaction(client, { authorization }, async () => {
    if (
      authorization.tenantId !== scope.tenantId ||
      authorization.callerKind !== "system" ||
      authorization.authentication?.method !== "system" ||
      !authorization.privacyCeiling.allowedCategories.some(
        (category) => category === "public_scene",
      )
    )
      throw new AuthorizationRefusedError("You do not have permission to visit this world.");
    const { values } = await authorize(client, { ...scope, watching: true });
    return readSenses(client, authorization, scope, values, through, onChange, onHearing);
  });
}

async function readListeners(
  client: PostgreSqlClient,
  values: HistoryValues,
  roles: readonly string[],
) {
  const identity = "principal_id, attribution->>'worldMembershipId', attribution->>'personaId'";
  const { rows } = await client.query(
    `SELECT principal_id, attribution->>'worldMembershipId' AS membership_id,
            attribution->>'personaId' AS persona_id, payload, payload_hash AS "payloadHash"
       FROM (
         SELECT DISTINCT ON (${identity}) event_id,principal_id,attribution,payload,payload_hash
         ${lineage} AND event_type='VisitorTransition'
         ORDER BY ${identity}, partition_sequence DESC
       ) latest WHERE clockgrove.visitor_authorized($1,$2,$3,$4,$5,$8,$9,$10,event_id)`,
    [...values, roles],
  );
  return rows.map(listenerOf).filter(isPlaced).sort(compareListeners);
}

function listenerOf(row: unknown) {
  const anchor = row as Record<string, unknown>;
  return {
    principalId: decodeOpaqueId(anchor.principal_id, "PrincipalId"),
    worldMembershipId: decodeOpaqueId(anchor.membership_id, "WorldMembershipId"),
    personaId: decodeOpaqueId(anchor.persona_id, "WorldPersonaId"),
    spaceId: placeAfter(decodeVisitorTransition(row)),
  };
}

type Listener = ReturnType<typeof listenerOf>;

/** Whether a visitor has a place now: one who left the world has none until they join again. */
export function isPlaced<T extends { readonly spaceId: SpaceId | null }>(
  visitor: T,
): visitor is T & { readonly spaceId: SpaceId } {
  return visitor.spaceId !== null;
}
=======
type Listener = VisitorIdentity;
>>>>>>> 26abc8a26cfe43d62945e4eb49eaa648171c98fe

export function compareListeners(a: Listener, b: Listener): number {
  return (
    compareIds(a.principalId, b.principalId) ||
    compareIds(a.worldMembershipId, b.worldMembershipId) ||
    compareIds(a.personaId, b.personaId)
  );
}

/** The things brought into a place, for its owner's memory or an act on a branch of it. */
export async function placeBrought(client: PostgreSqlClient, scope: Route, branch = false) {
  return readBrought(client, scope, branch ? await parentCut(client, scope) : undefined);
}

/** Which of `bodies` belong to people who may still visit, by the event that placed each. */
export async function visitRights(
  client: PostgreSqlClient,
  scope: Route,
  bodies: readonly Pick<VisitorBody, "placedBy">[],
): Promise<ReadonlySet<string>> {
  const { rows } = await client.query(
    `SELECT placed AS id FROM unnest($6::text[]) AS placed
      WHERE clockgrove.visitor_authorized($1,$2,$3,$4,$5,NULL,NULL,NULL,placed)`,
    [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.partitionId,
      scope.spaceId,
      bodies.map(({ placedBy }) => placedBy),
    ],
  );
  return new Set((rows as { id: string }[]).map(({ id }) => id));
}

/**
 * The carried table of a game with this key, as the latest ending of a game between its players left
 * it: for one the world's state no longer keeps. `null` when nobody has added to it.
 */
export async function readGameTable(
  client: PostgreSqlClient,
  scope: Pick<Route, "tenantId" | "timelineId" | "partitionId">,
  key: string,
): Promise<GameTable | null> {
  const { rows } = await client.query(
    `SELECT payload #> '{fact,table}' AS game_table FROM clockgrove.events
      WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3
        AND event_type = 'visitor.commons' AND payload #>> '{fact,table,key}' = $4
      ORDER BY partition_sequence DESC LIMIT 1`,
    [scope.tenantId, scope.timelineId, scope.partitionId, key],
  );
  const found = (rows[0] as { game_table: unknown } | undefined)?.game_table;
  return found === undefined ? null : decodeGameTable(found);
}

/**
 * Whether an act under `policy` reads where every visitor is: to tell who hears it, to judge the
 * world's games, or, for a join, whether the world has room.
 */
export function readsEveryone(
  policy: InstalledVisitorPolicy["policy"] | undefined,
  type: string,
): boolean {
  return Boolean(
    policy?.standingSounds?.length ||
      policy?.games?.length ||
      (type === "visitor.join" && policy?.maximumPlayers !== undefined),
  );
}

/** Whom a visitor act names or is aimed at, if a persona, and whether it gives them something. */
export function namedPersona(
  payload: unknown,
): { readonly personaId: string; readonly gift: boolean } | undefined {
  type Targeted = { recipient?: { kind: string; personaId: string } };
  type Given = Targeted & { kind?: unknown; to?: unknown; at?: Targeted["recipient"] };
  const input = payload as (Targeted & { action?: Given }) | null;
  // Part of an amount is given to whoever is named, a visitor or a character.
  if (input?.action?.kind === "amount-give" && typeof input.action.to === "string")
    return { personaId: input.action.to, gift: true };
  const recipient = input?.action?.recipient ?? input?.recipient ?? input?.action?.at;
  return recipient?.kind === "persona"
    ? { personaId: recipient.personaId, gift: input?.action?.recipient !== undefined }
    : undefined;
}

/** The desk item a bring names, if it names one. */
export function namedDeskItem(payload: unknown): string | undefined {
  const item = (payload as { item?: unknown } | null)?.item;
  return typeof item === "string" && MEDIA_ITEM_ID.test(item) ? item : undefined;
}

/**
 * Admits a lone visitor act before the owner switch, while begin_command holds the route lock, and
 * reads what the world's state does not say of it: what was brought here and written on it, brings
 * and withdrawals.
 */
export async function admitVisitor(
  client: PostgreSqlClient,
  scope: VisitorScope,
  authorization: RuntimeAuthorizationContext,
  roles: readonly string[],
  { type, payload }: { readonly type: string; readonly payload: unknown },
) {
  const thing = namedThing(payload);
  const { cut } = await authorizeVisitor(
    client,
    scope,
    // Who may take a thing out is `withdrawal` below: their token may name a role no membership holds.
    thing === undefined ? roles : undefined,
    thing === undefined ? undefined : VISITOR_WITHDRAW,
  );
  const brought = await readBrought(client, scope, cut);
  const item = namedDeskItem(payload);
  const bringing = item === undefined ? undefined : await readBringingItem(client, scope, item);
  const deletable =
    thing === undefined ? undefined : await readDeletable(client, authorization, scope, thing);
  const marks =
    // An attempt's words may become either.
    type === VISITOR_WRITE || type === VISITOR_REPLY || type === VISITOR_REFEREE
      ? await readMarks(client, scope, cut)
      : undefined;
  const withdrawal = deletable?.deletesAs && { held: deletable.held, by: deletable.deletesAs };
  return {
    brought,
    ...(bringing ? { bringing } : {}),
    ...(marks ? { marks } : {}),
    ...(withdrawal ? { withdrawal } : {}),
  };
}

/**
 * For the world's own withdrawal of a thing whose desk item is gone, under the partition's lock: what
 * was brought here, and whether it may be taken out.
 */
export async function lockedGoneThing(client: PostgreSqlClient, scope: Route, payload: unknown) {
  const { rows } = await client.query("SELECT clockgrove.desk_withdraws($1,$2,$3) AS may", [
    scope.tenantId,
    scope.worldId,
    namedThing(payload),
  ]);
  return {
    brought: await readBrought(client, scope, undefined),
    ...((rows[0] as { may: boolean }).may && {
      withdrawal: { by: "desk" as const, held: false },
    }),
  };
}

export function authorizeReader(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
) {
  if (
    authorization.tenantId !== scope.tenantId ||
    authorization.callerKind !== "person" ||
    authorization.authentication?.method !== "issuer-token" ||
    !authorization.privacyCeiling.allowedCategories.some((category) => category === "public_scene")
  )
    throw new AuthorizationRefusedError("You do not have permission to visit this world.");
  return authorizeVisitor(client, scope);
}

/** What was brought here through `through`, for a caller who may visit. */
export function visitorBrought(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  through: bigint,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { cut } = await authorizeReader(client, authorization, scope);
    return readBrought(client, scope, cut, through);
  });
}

/** Refuses a caller who may not read a visit of theirs. */
export function requireVisitor(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
): Promise<void> {
  return withClientTransaction(client, { authorization }, async () => {
    await authorizeReader(client, authorization, scope);
  });
}

/** One change of a standing sound a visitor heard, and where it stands in the journal. */
export interface VisitorHeard {
  readonly change: ReturnType<typeof visitorSoundChanges>[number];
  readonly sequence: bigint;
  readonly simulationTime: bigint;
  readonly spaceId: SpaceId;
  /** The pack's own id of the sound, which no player is shown. */
  readonly soundId: string;
  /** The exit it was heard through then, where the journal recorded one. */
  readonly exit: string | undefined;
}

/** Every change of a standing sound the caller heard through `through`, in the order heard. */
export function visitorHeard(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  through: bigint,
): Promise<readonly VisitorHeard[]> {
  return withClientTransaction(client, { authorization }, async () => {
    const { values } = await authorizeReader(client, authorization, scope);
    const { rows } = await withVisitorEvidence(client, authorization, () =>
      client.query(
        `SELECT partition_sequence::text AS sequence, simulation_time::text AS "simulationTime",
                event_id AS "eventId", command_id AS "commandId", event_type AS type, payload,
                payload_hash AS "payloadHash"
           ${lineage} AND event_type='visitor.hearing' AND partition_sequence<=$10
           AND payload->>'principalId'=clockgrove.runtime_principal_id()
           AND payload->>'worldMembershipId'=$8 AND payload->>'personaId'=$9
         ORDER BY partition_sequence`,
        [...values, through.toString()],
      ),
    );
    const visitor = { ...scope, principalId: authorization.principalId };
    return (
      rows as (Parameters<typeof decodeVisitorHearing>[0] & Record<string, string>)[]
    ).flatMap((row) => {
      const hearing = decodeVisitorHearing(row);
      const { spaceId, soundId, exit } = hearing;
      return visitorSoundChanges({ hearings: [hearing] }, visitor).map((change) => ({
        change,
        sequence: BigInt(row.sequence!),
        simulationTime: BigInt(row.simulationTime!),
        spaceId,
        soundId,
        exit,
      }));
    });
  });
}

/**
 * The events of a range that say what visitors found, lit and put out, for a server that folds the
 * place's state out of the public record. They are private evidence: only the state goes on.
 */
export function visitorSenseEvents(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  range: { readonly from: bigint; readonly to: bigint },
): Promise<readonly Uint8Array[]> {
  return withClientTransaction(client, { authorization }, async () => {
    const { rows } = await withVisitorEvidence(client, authorization, () =>
      client.query(
        `SELECT event_bytes AS bytes FROM clockgrove.events
          WHERE tenant_id=$1 AND timeline_id=$2 AND partition_id=$3 AND event_type='visitor.sense'
            AND partition_sequence BETWEEN $4 AND $5 ORDER BY partition_sequence`,
        [
          scope.tenantId,
          scope.timelineId,
          scope.partitionId,
          range.from.toString(),
          range.to.toString(),
        ],
      ),
    );
    return (rows as { bytes: Uint8Array }[]).map(({ bytes }) => bytes);
  });
}

/**
 * The personas of `beside`, the other visitors in the caller's room, in persona order. A persona is
 * listed only when exactly one person who may still visit uses it here: the rule a whisper's recipient
 * is resolved by, so every listed persona is one a whisper can reach.
 */
export function presentVisitors(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  beside: readonly VisitorBody[],
): Promise<WorldPersonaId[]> {
  if (beside.length === 0) return Promise.resolve([]);
  return withClientTransaction(client, { authorization }, async () => {
    await authorizeReader(client, authorization, scope);
    const { rows } = await client.query(
      `SELECT placed AS id FROM unnest($8::text[]) AS placed
        WHERE clockgrove.visitor_authorized($1,$2,$3,$4,$5,$6,$7,NULL,placed,$9)`,
      [...visitorValues(scope), beside.map(({ placedBy }) => placedBy), readGrant(scope)],
    );
    const rights = new Set((rows as { id: string }[]).map(({ id }) => id));
    const here = beside.filter(({ placedBy }) => rights.has(placedBy));
    return here
      .map(({ personaId }) => personaId)
      .filter((persona, _, all) => all.indexOf(persona) === all.lastIndexOf(persona))
      .sort(compareIds);
  });
}

/** How the caller came to where `body` stands, and the last gesture and remark `actorId` witnessed. */
export function visitorWitnessed(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  body: VisitorBody,
  through: bigint,
  actorId: string,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { values } = await authorizeReader(client, authorization, scope);
    const placed = await client.query(`${speakerHistory} AND event_id=$10`, [
      ...values,
      body.placedBy,
    ]);
    const { rows } = await client.query(
      `${speakerHistory} AND partition_sequence<=$10 AND event_type='visitor.mobility'
        AND payload->'witnesses' ? $11 AND payload->>'kind' IN ('pickup','drop','give')
        AND NOT payload ? 'asked'
        ORDER BY partition_sequence DESC LIMIT 1`,
      [...values, through.toString(), actorId],
    );
    const event = rows[0] as
      | { payload: { kind: "pickup" | "drop" | "give" }; payloadHash: string }
      | undefined;
    const { rows: remarks } = await client.query(
      `${speakerHistory} AND partition_sequence<=$10 AND event_type='VisitorSpeech'
        AND payload->'witnesses' ? $11 AND payload->>'kind' IN ('say','emote')
        AND NOT payload ? 'speakerActorId'
        ORDER BY partition_sequence DESC LIMIT 1`,
      [...values, through.toString(), actorId],
    );
    const speech = remarks.length ? decodeVisitorSpeech(remarks[0]) : undefined;
    return {
      ...decodeVisitorTransition(placed.rows[0]),
      ...(event && { witnessed: event.payload.kind }),
      ...(speech &&
        speech.kind !== "whisper" && {
          quote: { kind: speech.kind, text: speech.text } as const,
        }),
    };
  });
}
