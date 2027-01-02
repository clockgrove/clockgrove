import {
  AuthorizationRefusedError,
  type BringingItem,
  type BroughtThing,
  decodeCanonicalNode,
  decodeGameTable,
  decodeVisitorHearing,
  decodeVisitorSpeech,
  decodeVisitorTransition,
  type GameTable,
  type HeldWords,
  type InstalledVisitorPolicy,
  type JournalExecuteRequest,
  MEDIA_ITEM_ID,
  type RuntimeAuthorizationContext,
  VISITOR_REFEREE,
  VISITOR_REPLY,
  VISITOR_WAIT,
  VISITOR_WITHDRAW,
  VISITOR_WRITE,
  type VisitorBody,
  type VisitorIdentity,
  visitorCommandGrant,
  visitorKey,
  visitorSoundChanges,
  type WorldPartitionScope,
} from "@clockgrove/application";
import {
  CommandIdempotencyInvariantError,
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

// A branch owns its opening omissions. A later live undo must not change
// the evidence available to its visitors.
export const lineage = `FROM clockgrove.journal_events AS events WHERE tenant_id=$1 AND world_id=$2 AND partition_id=$4
      AND space_id=$5 AND (timeline_id=$3 OR (timeline_id=$6 AND partition_sequence<=$7))
      AND NOT EXISTS (SELECT FROM clockgrove.taken_back gone
        WHERE (gone.tenant_id,gone.timeline_id,gone.partition_id)=($1,$3,$4)
          AND gone.after_sequence < events.partition_sequence
          AND gone.through_sequence >= events.partition_sequence)`;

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
// visitor_authorized takes FOR SHARE locks on live memberships even for readers.
// Its callers need writable transactions to hold those locks through the protected reads.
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
  const { rows } = await withClientTransaction(
    client,
    { authorization, begin: "BEGIN READ ONLY" },
    () =>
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
  return decodeBrought(rows);
}

export function decodeBrought(rows: readonly unknown[]): BroughtThing[] {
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
export async function readMarks(client: PostgreSqlClient, scope: Route, cut: Cut | undefined) {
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
 * Holds a writing's checked words under its id, in the transaction that commits the event putting them
 * on a thing, so words whose act does not commit are never stored. The journal carries the id alone.
 */
export async function holdMediaWriting(
  client: PostgreSqlClient,
  { command }: Pick<JournalExecuteRequest, "command">,
  { id, words }: HeldWords,
): Promise<void> {
  const { tenantId, worldId } = command.target;
  const { rows } = await client.query("SELECT clockgrove.hold_media_writing($1,$2,$3,$4) AS held", [
    tenantId,
    worldId,
    id,
    words,
  ]);
  if (!(rows[0] as { held: boolean }).held)
    throw new CommandIdempotencyInvariantError(command.commandId);
}

/** The key a media item's writes lock, of a tenant ($1), world ($2) and item ($3). */
export const MEDIA_ITEM_LOCK =
  "hashtextextended('media_items' || '/' || $1 || '/' || $2 || '/' || $3, 1926)";

/**
 * The caller's own media item a bring names, kept or reduced to its words: its kind and the SHA-256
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
       FROM clockgrove.media_items WHERE tenant_id=$1 AND world_id=$2 AND item_id=$3
       AND state IN ('kept','words') AND principal_id=clockgrove.runtime_principal_id()`,
    [scope.tenantId, scope.worldId, item],
  );
  const row = rows[0] as { kind: "photo" | "sound"; wordsSha256: string } | undefined;
  return row && { item, kind: row.kind, wordsSha256: row.wordsSha256 };
}

/** The most recently passed items a player's words may bring in. */
const PASSED_LIMIT = 8;
export const passedMediaSql = `SELECT item_id AS item,kind FROM clockgrove.media_items
        WHERE tenant_id=$1 AND world_id=$2 AND state IN ('kept','words')
          AND principal_id=clockgrove.runtime_principal_id()
        ORDER BY recorded_at DESC,item_id LIMIT ${PASSED_LIMIT}`;

/** The photos and recordings the caller uploaded and can still bring, newest first. */
export function passedMedia(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  { tenantId, worldId }: Pick<Route, "tenantId" | "worldId">,
): Promise<readonly { readonly item: string; readonly kind: "photo" | "sound" }[]> {
  return withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, async () => {
    const { rows } = await client.query(passedMediaSql, [tenantId, worldId]);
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
  return withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, async () => {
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
  /** The sender's principal id. */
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

/** The brought thing `key` names, by its own id or its media item's; undefined for anyone else. */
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
 * Begins the deletion of `item`, before file erasure; false when its caller may not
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

type Listener = VisitorIdentity;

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
 * The membership roles of each of `bodies` who may still visit, by `visitorKey`, read by the event
 * that placed each. Their memberships stay locked until the transaction ends, as `visitRights` has it.
 */
export async function visitorRoles(
  client: PostgreSqlClient,
  scope: Route,
  bodies: readonly VisitorBody[],
): Promise<Readonly<Record<string, readonly string[]>>> {
  if (bodies.length === 0) return {};
  const { rows } = await client.query(
    `SELECT placed AS id, clockgrove.placed_visitor_roles($1,$2,$3,$4,$5,placed) AS roles
       FROM unnest($6::text[]) AS placed`,
    [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.partitionId,
      scope.spaceId,
      bodies.map(({ placedBy }) => placedBy),
    ],
  );
  const read = new Map(
    (rows as { id: string; roles: string[] | null }[]).map(({ id, roles }) => [id, roles]),
  );
  return Object.fromEntries(
    bodies.flatMap((body) => {
      const roles = read.get(body.placedBy);
      return roles ? [[visitorKey(body), roles]] : [];
    }),
  );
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
 * world's games, to deal its pieces, or, for a join, whether the world has room, or, for a wait,
 * whether they are alone.
 */
export function readsEveryone(
  policy: InstalledVisitorPolicy["policy"] | undefined,
  type: string,
): boolean {
  return Boolean(
    policy?.standingSounds?.length ||
      policy?.fastenings?.length ||
      policy?.games?.length ||
      policy?.holdings?.length ||
      type === VISITOR_WAIT ||
      type === "visitor.stand" ||
      (type === "visitor.join" && policy?.maximumPlayers !== undefined),
  );
}

/** The media item a bring names, if it names one. */
export function namedMediaItem(payload: unknown): string | undefined {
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
  /** The room of the place they asked from, whose membership says what they may delete. */
  asked: SpaceId,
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
  const item = namedMediaItem(payload);
  const bringing = item === undefined ? undefined : await readBringingItem(client, scope, item);
  const deletable =
    thing === undefined
      ? undefined
      : await readDeletable(client, authorization, { ...scope, spaceId: asked }, thing);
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
 * For the world's own withdrawal of a thing whose media item is gone, under the partition's lock: what
 * was brought here, and whether it may be taken out.
 */
export async function lockedGoneThing(client: PostgreSqlClient, scope: Route, payload: unknown) {
  const { rows } = await client.query("SELECT clockgrove.world_withdraws($1,$2,$3) AS by", [
    scope.tenantId,
    scope.worldId,
    namedThing(payload),
  ]);
  const { by } = rows[0] as { by: "bringer" | "owner" | "world" | null };
  return {
    brought: await readBrought(client, scope, undefined),
    ...(by && { withdrawal: { by, held: false } }),
  };
}

export function authorizeReader(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
) {
  assertReader(authorization, scope);
  return authorizeVisitor(client, scope);
}

export function assertReader(
  authorization: RuntimeAuthorizationContext,
  scope: Pick<VisitorScope, "tenantId">,
) {
  if (
    authorization.tenantId !== scope.tenantId ||
    authorization.callerKind !== "person" ||
    authorization.authentication?.method !== "issuer-token" ||
    !authorization.privacyCeiling.allowedCategories.some((category) => category === "public_scene")
  )
    throw new AuthorizationRefusedError("You do not have permission to visit this world.");
}

/**
 * `requireVisitor` for a member who is away, whom the world itself reads for to learn whether there is
 * news for them (issue 2086). Only a system context that names that member and may see the public scene
 * passes, and only while the database finds their own membership in force with the right to observe.
 */
export function requireAbsentVisitor(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
): Promise<void>;
export function requireAbsentVisitor(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  bodies: readonly VisitorBody[],
): Promise<readonly VisitorBody[]>;
export function requireAbsentVisitor(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  bodies?: readonly VisitorBody[],
): Promise<void | readonly VisitorBody[]> {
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
    const observer = { ...scope, watching: true };
    await authorizeVisitor(client, observer);
    return bodies ? authorizedBodies(client, observer, bodies) : undefined;
  });
}

/** A deletion notice follows the original sender even after the item and its words are gone. */
export function visitorBroughtItem(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  objectId: string,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { values } = await authorizeReader(client, authorization, scope);
    const { rows } = await client.query(
      `${speakerHistory} AND event_type='visitor.brought' AND payload->>'objectId'=$10 LIMIT 1`,
      [...values, objectId],
    );
    return rows.length !== 0;
  });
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

/** Earlier play belongs only on the map, never in the body used to decide an act. */
export function readEarlierPlaces(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { cut } = await authorizeReader(client, authorization, scope);
    if (cut || scope.watching) return [];
    const { rows } = await client.query(
      "SELECT * FROM clockgrove.earlier_map($1,$2,$3,$4,$5,$6,$7)",
      visitorValues(scope),
    );
    return decodeEarlierPlaces(rows);
  });
}

export function decodeEarlierPlaces(rows: readonly unknown[]) {
  return rows.map((row) => {
    const { observation, taken } = row as { observation: unknown; taken: unknown[] };
    return {
      place: decodeCanonicalNode(observation),
      crossings: taken.map((node) => decodeCanonicalNode(node) as VisitorBody["crossings"][number]),
    };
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
  readonly distanceM?: number;
  /** The exit it was heard through then, where the journal recorded one. */
  readonly exit: string | undefined;
}

/** Only the position of the latest fastening this visitor saw, never its source or other witnesses. */
export function latestDoorWitness(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  through: bigint,
): Promise<string> {
  return withClientTransaction(client, { authorization }, async () => {
    const { values } = await authorizeReader(client, authorization, scope);
    const { rows } = await withVisitorEvidence(client, authorization, () =>
      client.query(
        `SELECT partition_sequence::text AS sequence
           ${lineage} AND event_type='visitor.sense' AND payload->>'kind'='door-seen'
           AND payload->>'principalId'=clockgrove.runtime_principal_id()
           AND payload->>'worldMembershipId'=$8 AND payload->>'personaId'=$9
           AND partition_sequence<=$10 ORDER BY partition_sequence DESC LIMIT 1`,
        [...values, through.toString()],
      ),
    );
    return (rows[0] as { sequence: string } | undefined)?.sequence ?? "0";
  });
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
                event_id AS "eventId", command_id AS "commandId", attribution, event_type AS type, payload,
                payload_hash AS "payloadHash"
           ${lineage} AND event_type='visitor.hearing' AND partition_sequence<=$10
           AND payload->>'principalId'=clockgrove.runtime_principal_id()
           AND payload->>'worldMembershipId'=$8 AND payload->>'personaId'=$9
         ORDER BY partition_sequence`,
        [...values, through.toString()],
      ),
    );
    return decodeHeard(rows, { ...scope, principalId: authorization.principalId });
  });
}

export function decodeHeard(
  rows: readonly unknown[],
  visitor: VisitorIdentity,
): readonly VisitorHeard[] {
  return (rows as (Parameters<typeof decodeVisitorHearing>[0] & Record<string, string>)[]).flatMap(
    (row) => {
      const hearing = decodeVisitorHearing(row);
      const { spaceId, soundId, exit, distanceM } = hearing;
      return visitorSoundChanges({ hearings: [hearing] }, visitor).map((change) => ({
        change,
        sequence: BigInt(row.sequence!),
        simulationTime: BigInt(row.simulationTime!),
        spaceId,
        soundId,
        ...(distanceM === undefined ? {} : { distanceM }),
        exit,
      }));
    },
  );
}

/**
 * The events of a range that say what visitors found, lit and put out, and what they hold unseen, for a
 * server that folds the place's state out of the public record. They are private evidence: only the
 * state goes on, and to each visitor what is theirs.
 */
export function visitorEvidenceEvents(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  range: { readonly from: bigint; readonly to: bigint },
): Promise<readonly Uint8Array[]> {
  return withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, async () => {
    const { rows } = await withVisitorEvidence(client, authorization, () =>
      client.query(
        `SELECT event_bytes AS bytes FROM clockgrove.events
          WHERE tenant_id=$1 AND timeline_id=$2 AND partition_id=$3 AND event_type IN ('visitor.sense','visitor.holding')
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
export async function presentVisitors(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  beside: readonly VisitorBody[],
): Promise<WorldPersonaId[]> {
  return presentPersonas(await visitorsWhoMay(client, authorization, scope, beside));
}

export function presentPersonas(here: readonly VisitorBody[]) {
  return here
    .map(({ personaId }) => personaId)
    .filter((persona, _, all) => all.indexOf(persona) === all.lastIndexOf(persona))
    .sort(compareIds);
}

/** Those of `bodies` who may still visit, read as a caller who may. */
export function visitorsWhoMay(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  bodies: readonly VisitorBody[],
): Promise<readonly VisitorBody[]> {
  if (bodies.length === 0) return Promise.resolve([]);
  return withClientTransaction(client, { authorization }, async () => {
    await authorizeReader(client, authorization, scope);
    return authorizedBodies(client, scope, bodies);
  });
}

async function authorizedBodies(
  client: PostgreSqlClient,
  scope: VisitorScope,
  bodies: readonly VisitorBody[],
) {
  const { rows } = await client.query(
    `SELECT placed AS id FROM unnest($8::text[]) AS placed
        WHERE clockgrove.visitor_authorized($1,$2,$3,$4,$5,$6,$7,NULL,placed,$9)`,
    [...visitorValues(scope), bodies.map(({ placedBy }) => placedBy), readGrant(scope)],
  );
  const rights = new Set((rows as { id: string }[]).map(({ id }) => id));
  return bodies.filter(({ placedBy }) => rights.has(placedBy));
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
        AND (payload->'witnesses' ? $11 OR payload->>'feltBy'=$11) AND payload->>'kind' IN ('pickup','drop','give')
        AND NOT payload ? 'asked'
        ORDER BY partition_sequence DESC LIMIT 1`,
      [...values, through.toString(), actorId],
    );
    const event = rows[0] as
      | { payload: { feltBy?: string; kind: "pickup" | "drop" | "give" }; payloadHash: string }
      | undefined;
    const { rows: remarks } = await client.query(
      `${speakerHistory} AND partition_sequence<=$10 AND event_type='VisitorSpeech'
        AND payload->'witnesses' ? $11 AND payload->>'kind' IN ('say','emote')
        AND NOT payload ? 'speakerActorId'
        ORDER BY partition_sequence DESC LIMIT 1`,
      [...values, through.toString(), actorId],
    );
    const speech = remarks.length ? decodeVisitorSpeech(remarks[0]) : undefined;
    const placing = decodeVisitorTransition(placed.rows[0]);
    return {
      // Whoever was borne along since came here with a load, which is no way of their own.
      ...(placing.kind !== "left" && placing.spaceId === body.spaceId
        ? placing
        : {
            kind: "joined" as const,
            spaceId: body.spaceId!,
            arrivals: [],
            departures: [],
          }),
      ...(body.playerName && { playerName: body.playerName }),
      ...(event && {
        witnessed: event.payload.feltBy === actorId ? ("felt" as const) : event.payload.kind,
      }),
      ...(speech &&
        speech.kind !== "whisper" && {
          quote: { kind: speech.kind, text: speech.text } as const,
        }),
    };
  });
}
