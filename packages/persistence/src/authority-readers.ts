import type {
  IdentityLinkPort,
  PrincipalMappingPort,
  RuntimeAuthorizationContext,
  RuntimeAuthorizationMetadata,
  RuntimeAuthorizationScope,
  VerifiedExternalIdentity,
  WorldAuthorizationPort,
} from "@clockgrove/application";
import {
  type BrowserScope,
  decodeBrowserScope,
  decodeOpaqueId,
  decodePrivacyCeiling,
  type PrincipalId,
} from "@clockgrove/contracts";
import { type WordHistory, wordHistorySql } from "./postgres-referee.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { authorizedRead, withClientTransaction } from "./postgres-transaction.js";
import { passedMediaSql } from "./postgres-visitors.js";
import { decodeWorldAct } from "./postgres-world-act.js";
import { decodeUploads } from "./postgres-world-owner.js";
import { townBirthSql } from "./postgres-world-provisioning.js";

/** Management lookup seam: raw SDK subject never enters application/domain contracts. */
export class PostgreSqlManagementReaders implements PrincipalMappingPort, IdentityLinkPort {
  constructor(private readonly client: PostgreSqlClient) {}

  /** Links an unlinked (issuer, subject) pair to a live principal through `link_identity`, recording its linker. */
  async linkIdentity(
    issuer: string,
    subject: string,
    principalId: PrincipalId,
    linkedBy: { readonly issuer: string; readonly subject: string },
  ): Promise<"linked" | "taken"> {
    const linked = await withClientTransaction(this.client, {}, async () => {
      const { rows } = await this.client.query(
        "SELECT clockgrove_management.link_identity($1, $2, $3, $4, $5, $6) AS linked",
        [
          issuer,
          subject,
          principalId,
          `identity-${crypto.randomUUID()}`,
          linkedBy.issuer,
          linkedBy.subject,
        ],
      );
      return (rows[0] as { linked?: unknown } | undefined)?.linked;
    });
    if (typeof linked !== "boolean") throw new Error("malformed identity link");
    return linked ? "linked" : "taken";
  }

  /** Identity is the pair (issuer, subject); a padded or empty half refuses. */
  async resolveIdentity(issuer: string, subject: string) {
    return (await checkCaller(this.client, issuer, subject))?.externalIdentityId;
  }

  async resolvePrincipal(identity: VerifiedExternalIdentity) {
    if (!identity.tokenSubject) return undefined;
    const caller = await checkCaller(
      this.client,
      identity.authentication.issuer,
      identity.tokenSubject,
    );
    return caller?.externalIdentityId === identity.externalIdentityId
      ? caller.principalId
      : undefined;
  }
}

type Row = Record<string, unknown>;
function workspaceOf(row: Row | null) {
  if (!row) return undefined;
  return {
    principalId: decodeOpaqueId(row.principal_id, "PrincipalId"),
    tenantId: decodeOpaqueId(row.tenant_id, "TenantId"),
    membershipId: decodeOpaqueId(row.membership_id, "WorkspaceMembershipId"),
    roles: ids(row.roles, "RoleId"),
    grants: ids(row.grants, "GrantRef"),
  };
}

function physicalOf(
  facts: Row | null,
  principalId: PrincipalId,
  scope: RuntimeAuthorizationScope,
  access: "read" | "command",
) {
  if (facts == null) return undefined;
  const grants = ids(facts.grants, "GrantRef").filter(
    (grant) =>
      (grant === "runtime:world-observe" || grant === "runtime:world-inspect") ===
      (access === "read"),
  );
  return {
    ...scope,
    principalId,
    membershipId: decodeOpaqueId(facts.membership, "WorldMembershipId"),
    personaId: decodeOpaqueId(facts.persona, "WorldPersonaId"),
    roles: ids(facts.roles, "RoleId"),
    grants,
    privacyCeiling: decodePrivacyCeiling({
      version: 1,
      allowedCategories: access === "read" ? facts.categories : ["public_scene"],
    }),
  };
}

function membershipOf(
  row: Row | null,
  metadata?: Pick<RuntimeAuthorizationMetadata, "privateEntry">,
) {
  if (!row) return undefined;
  // Voluntary departure bars re-entry too, but carries no removal notice.
  if (Array.isArray(row.roles) && row.roles.includes("player-left")) return undefined;
  const playing = !metadata?.privateEntry;
  if (
    (row.banned_at !== null && row.banned_at !== undefined) ||
    (playing && row.player_banned === true)
  )
    return {
      principalId: decodeOpaqueId(row.principal_id, "PrincipalId"),
      tenantId: decodeOpaqueId(row.tenant_id, "TenantId"),
      worldId: decodeOpaqueId(row.world_id, "WorldId"),
      timelineId: decodeOpaqueId(row.timeline_id, "TimelineId"),
      spaceId: decodeOpaqueId(row.space_id, "SpaceId"),
      membershipId: decodeOpaqueId(row.membership_id, "WorldMembershipId"),
      banned: true as const,
    };
  if (playing && !row.player_membership) return undefined;
  return {
    principalId: decodeOpaqueId(row.principal_id, "PrincipalId"),
    ...(playing && row.signed_in === true && { guestSignedIn: true }),
    ...(playing &&
      row.player_id !== row.principal_id && {
        playerPrincipalId: decodeOpaqueId(row.player_id, "PrincipalId"),
      }),
    tenantId: decodeOpaqueId(row.tenant_id, "TenantId"),
    worldId: decodeOpaqueId(row.world_id, "WorldId"),
    timelineId: decodeOpaqueId(row.timeline_id, "TimelineId"),
    spaceId: decodeOpaqueId(row.space_id, "SpaceId"),
    membershipId: decodeOpaqueId(
      playing ? row.player_membership : row.membership_id,
      "WorldMembershipId",
    ),
    personaId: decodeOpaqueId(playing ? row.player_persona : row.persona_id, "WorldPersonaId"),
    roles: ids(row.roles, "RoleId"),
    grants: ids(
      Array.isArray(row.roles) &&
        row.roles.includes("owner") &&
        !row.roles.includes("actor") &&
        typeof row.principal_id === "string" &&
        !row.principal_id.startsWith("system:") &&
        Array.isArray(row.grants)
        ? [...new Set([...row.grants, ...OWNER_DEFAULT_GRANTS])]
        : row.grants,
      "GrantRef",
    ),
    privacyCeiling: decodePrivacyCeiling(row.privacy_ceiling),
  };
}

function stands({ refusal, membership, physical, recorded, conversation }: Row): boolean {
  if (refusal) return false;
  const row = membership as Row | null;
  if (!row) return Boolean(physical ?? recorded ?? conversation);
  return !row.banned_at && row.player_banned !== true && Boolean(row.player_membership);
}

// Materialize each effect once, in order, in the runtime role. The caller function installs
// the mapped principal locally. A refused body still consumes the exchange reservation.
const guestStatement = (privateEntry: string, activity: string) => `WITH settings AS MATERIALIZED (
    SELECT set_config('app.private_guest_entry',${privateEntry},true) AS private_entry,
      set_config('app.guest_activity',${activity},true) AS activity
  )
  SELECT admitted_principal_id, admitted_persona_id FROM settings,
    LATERAL clockgrove_management.admit_world_guest(
      $1,$2,$3,$4,CASE WHEN settings.activity IS NOT NULL THEN $5::text END)`;

const budgetStatement = (
  mcp: boolean,
  guest = false,
) => `WITH ${guest ? `guest AS MATERIALIZED (${guestStatement("'on'", "'off'")}), ` : ""}checked AS MATERIALIZED (
  SELECT clockgrove.check_caller($1,$2,$3,$4,$5,$6,$7,$8,$9) AS facts${guest ? " FROM guest" : ""}
), charged AS MATERIALIZED (
  SELECT facts, CASE WHEN facts ? 'principal_id' THEN
    ${mcp ? "clockgrove.reserve_world_mcp_request('exchange',1)" : "true"} END AS exchange FROM checked
), budget AS MATERIALIZED (
  SELECT *, CASE WHEN exchange THEN ${mcp ? "clockgrove.reserve_world_mcp_request('body',$10)" : "$10::integer IS NOT NULL"} END AS admitted
  FROM charged
)`;
const preparation = (mcp: boolean) => `${budgetStatement(mcp)}, destination AS MATERIALIZED (
  SELECT *, CASE WHEN admitted AND facts->>'refusal' IS NULL
    AND facts#>>'{membership,player_membership}' IS NOT NULL
    AND facts#>>'{membership,signed_in}' IS DISTINCT FROM 'true'
    AND (facts#>'{membership,grants}' ? 'runtime:world-command' OR facts#>'{membership,roles}' ? 'world-watcher')
    AND facts#>>'{membership,player_banned}' IS DISTINCT FROM 'true'
    AND ($11::text IS NULL OR $11=encode(sha256(convert_to(facts->>'principal_id','UTF8')),'hex'))
    THEN CASE WHEN $5 LIKE 'branch:%' THEN $6 ELSE coalesce(clockgrove.home_of_space($3,$4,$6),$6) END
    END AS home FROM budget
)
SELECT d.*, a.* FROM destination d LEFT JOIN LATERAL (
  SELECT act.*, CASE WHEN $5 NOT LIKE 'branch:%' THEN clockgrove.mark_world_played($3,$4,NULL) END AS played,
    (SELECT jsonb_build_object('pack_id',pack_id,'pack_version',pack_version,
       'content_hash',content_hash,'shop_quote_salt',shop_quote_salt)
     FROM clockgrove_birth.pack_installations
     WHERE act.tenant_member AND act.status IS NULL AND tenant_id=$3 AND world_id=$4) AS installation
  FROM clockgrove.prepare_world_act($3,$4,$5,d.home,d.facts->>'principal_id',
    d.facts->>'external_identity_id',$12,NULL,NULL,$8,NULL,NULL) act
  WHERE d.home IS NOT NULL
) a ON true`;

// Use the same history and uploads as the standalone visitor route. A confirmation
// still needs the specific command named by the validated tool input at the place.
function forAdmittedPlayer(sql: string) {
  const fields: Record<string, string> = {
    1: "(head.facts#>>'{membership,tenant_id}')",
    2: "(head.facts#>>'{membership,world_id}')",
    3: "(head.facts#>>'{membership,timeline_id}')",
    4: "head.home",
    9: "(head.facts#>>'{membership,player_membership}')",
    10: "(head.facts#>>'{membership,player_persona}')",
    11: "NULL",
  };
  return sql.replace(/\$(\d+)/gu, (_, index: string) => fields[index]!);
}

// Preparation uses the account. The visitor's history belongs to the player they
// control, with exactly the ceiling returned by the scoped membership check.
const playStatement = (mcp: boolean) => `WITH admitted AS MATERIALIZED (${preparation(mcp)}),
  player AS MATERIALIZED (
    SELECT *, set_config('app.principal_id',facts#>>'{membership,player_id}',true),
      set_config('app.privacy_ceiling',facts#>>'{membership,privacy_ceiling}',true)
    FROM admitted WHERE $13::boolean AND tenant_member AND ready AND status IS NULL AND partition_id IS NOT NULL
      AND timeline_kind='live' AND coalesce(mode,'active') NOT IN ('read_only','paused')
      AND facts#>'{membership,grants}' ? 'runtime:world-command'
      AND facts#>'{membership,privacy_ceiling,allowedCategories}' ? 'public_scene'
  )
  SELECT admitted.*, words.* FROM admitted LEFT JOIN LATERAL (
    SELECT (${forAdmittedPlayer(wordHistorySql)}) AS word_history,
      ARRAY(SELECT to_jsonb(upload) FROM (${forAdmittedPlayer(passedMediaSql)}) upload) AS uploads,
      state.covered_head_sequence::text AS covered,
      CASE WHEN clockgrove.visitor_authorized($3,$4,$5,head.partition_id,head.home,
        head.facts#>>'{membership,player_membership}', head.facts#>>'{membership,player_persona}')
      THEN ARRAY(SELECT field#>>'{1,1}' FROM clockgrove.partition_state_rows body
        CROSS JOIN LATERAL jsonb_array_elements(body.value->1) field
        WHERE body.tenant_id=$3 AND body.timeline_id=$5 AND body.partition_id=head.partition_id
          AND body.collection='visitor' AND field->>0='placedBy'
          AND clockgrove.visitor_authorized($3,$4,$5,head.partition_id,head.home,
            head.facts#>>'{membership,player_membership}',head.facts#>>'{membership,player_persona}',
            NULL,field#>>'{1,1}')) END AS present,
      state.clock_owner_generation::text AS generation,
      clockgrove.resolve_ready_clock_principal($3,$4,$5,head.home) AS clock_principal,
      greatest(
        (SELECT max(through_sequence) FROM clockgrove.taken_back
           WHERE tenant_id=$3 AND timeline_id=$5 AND partition_id=head.partition_id),
        (SELECT max(partition_sequence) FROM clockgrove.journal_events
           WHERE tenant_id=$3 AND world_id=$4 AND timeline_id=$5 AND partition_id=head.partition_id
             AND space_id=head.home AND event_type='VisitorTransition'
             AND partition_sequence<=state.covered_head_sequence
             AND principal_id=clockgrove.runtime_principal_id()
             AND (payload->>'kind'='joined' OR payload->>'crossing'='arrives')),0
      )::text AS visit_start
    FROM player head JOIN clockgrove.partition_states state
      ON state.tenant_id=$3 AND state.world_id=$4 AND state.timeline_id=$5
        AND state.partition_id=head.partition_id
  ) words ON true`;

const mcpPlay = playStatement(true);
const appPlay = playStatement(false);

// Entry has already decided which destination this verified subject may visit.
// The volatile caller and preparation functions see membership created in this statement.
export function entryPlaySql(first: number) {
  const issuer = "$" + first,
    subject = "$" + (first + 1),
    tenant = "$" + (first + 2),
    command = "$" + (first + 3);
  return `, destination AS MATERIALIZED (
    SELECT e.*, CASE WHEN e."as"='play' THEN clockgrove.check_caller(
      ${issuer},${subject},${tenant},e."worldId",e."timelineId",e."spaceId",NULL,NULL,'play') END AS facts
    FROM entered e
  )
  SELECT d.*, a.* FROM destination d LEFT JOIN LATERAL (
    SELECT act.*, clockgrove.mark_world_played(${tenant},d."worldId",NULL) AS played
    FROM clockgrove.prepare_world_act(${tenant},d."worldId",d."timelineId",d.home,
      d.facts->>'principal_id',d.facts->>'external_identity_id',${command},NULL,NULL,NULL,NULL,NULL) act
    WHERE d.facts#>>'{membership,player_membership}' IS NOT NULL AND d.facts->>'refusal' IS NULL
  ) a ON true`;
}

export interface CallerTarget {
  readonly mediaSend?: boolean;
  readonly previous?: RuntimeAuthorizationScope;
  readonly entry?: "cold" | "warm";
  /** The signed destination subject is retrySubject(principal). Guests carry their own scope. */
  readonly play?: {
    readonly app?: true;
    readonly work: number;
    readonly act?: boolean;
    readonly subject?: string;
    readonly commandId: string;
  };
  readonly scope: RuntimeAuthorizationScope;
  readonly requestId?: string | undefined;
  readonly correlationId?: string | undefined;
  /** Null reads standing without renewing a place before the destination is known. */
  readonly activity: "play" | "private" | "list" | null;
}

function mediaPolicies(tenant: string, world: string) {
  return `(SELECT jsonb_agg(convert_from(r.content,'UTF8')::jsonb ORDER BY r.path)
    FROM clockgrove_birth.pack_installations i
    JOIN clockgrove_birth.pack_artifact_resources r USING(tenant_id,pack_id,pack_version)
    WHERE i.tenant_id=${tenant} AND i.world_id=${world} AND r.resource_kind='policies')`;
}

/** Read again after checking, in an implicit transaction that ends before storage. */
export async function currentMediaPolicies(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  worldId: string,
) {
  const { rows } = await authorizedRead(
    client,
    authorization,
    `SELECT ${mediaPolicies("caller.tenant", "$1")} AS policies`,
    [worldId],
  );
  return (rows[0] as { policies: unknown[] | null }).policies ?? [];
}

// check_caller installs transaction-local tenant and principal settings. Correlate
// each protected read with its materialized result so RLS runs after the check.
const mediaCaller = `WITH checked AS MATERIALIZED (
  SELECT clockgrove.check_caller($1,$2,$3,$4,$5,$6,$7,$8,$9) AS facts, $3 AS tenant
)
SELECT facts, CASE WHEN facts->>'principal_id' IS NOT NULL THEN jsonb_build_object(
  'policies', ${mediaPolicies("checked.tenant", "$4")},
  'notice', (SELECT notice FROM clockgrove.media_consents WHERE tenant_id=$3 AND world_id=$4
    AND principal_id=facts->>'principal_id'),
  'expires', clockgrove.media_expires_with_world($3,$4),
  'town', clockgrove.media_search_town($3,$4)
) END AS media FROM checked`;

/** One implicit transaction on the runtime connection. Refusals are data so the statement commits. */
export async function checkCaller(
  client: PostgreSqlClient,
  issuer: string,
  subject: string,
  target?: CallerTarget,
  question?: import("./postgres-world-owner.js").VisitorQuestion,
) {
  if (!issuer || !subject || issuer.trim() !== issuer || subject.trim() !== subject)
    return undefined;
  const scope = target?.scope;
  const admission =
    scope &&
    !target?.play &&
    !target?.entry &&
    !target?.mediaSend &&
    !scope.timelineId.startsWith("branch:")
      ? question
      : undefined;
  const check = "SELECT clockgrove.check_caller($1,$2,$3,$4,$5,$6,$7,$8,$9) AS facts";
  const row = await one(
    client,
    target?.entry
      ? `${budgetStatement(true)} SELECT budget.*${target.previous ? `,(SELECT (prior#>>'{membership,banned_at}' IS NOT NULL OR prior#>>'{membership,player_banned}'='true') FROM (SELECT clockgrove.check_caller($1,$2,$3,$11,$12,$13,NULL,NULL,'list') AS prior) p) AS removed` : ""}${target.entry === "cold" ? `, CASE WHEN admitted THEN ${townBirthSql("$3", "$4", "$5", "$6")} END AS town_birth` : ""} FROM budget`
      : target?.play
        ? target.play.app
          ? appPlay
          : mcpPlay
        : target?.mediaSend
          ? mediaCaller
          : (admission?.statement(check) ?? check),
    [
      issuer,
      subject,
      scope?.tenantId ?? null,
      scope?.worldId ?? null,
      scope?.timelineId ?? null,
      scope?.spaceId ?? null,
      target?.requestId ?? null,
      target?.correlationId ?? null,
      target?.activity ?? null,
      ...(target?.entry
        ? [
            target.play!.work,
            ...(target.previous
              ? [target.previous.worldId, target.previous.timelineId, target.previous.spaceId]
              : []),
          ]
        : target?.play
          ? [
              target.play.work,
              target.play.subject ?? null,
              target.play.commandId,
              !!target.play.act,
            ]
          : (admission?.parameters() ?? [])),
    ],
  );
  admission?.prepare(row);
  return decodeEntryPlay(client, row, target);
}

export async function decodeEntryPlay(
  client: PostgreSqlClient,
  value: unknown,
  target?: CallerTarget,
) {
  const row = value as Row | undefined;
  const scope = target?.scope;
  const facts = row?.facts as Row | undefined;
  if (!facts?.external_identity_id) return undefined;
  const principalId = decodeOpaqueId(facts.principal_id, "PrincipalId");
  return {
    ...(row?.media != null && {
      media: row.media as {
        policies: unknown[] | null;
        notice: string | null;
        expires: boolean;
        town: string | null;
      },
    }),
    ...(target?.play &&
      scope &&
      row && {
        play: {
          work: target.play.work,
          ...(row.town_birth != null && { townBirth: row.town_birth }),
          ...(row.removed === true && { removed: true }),
          admitted: row.admitted === true,
          played: row.played === true,
          commandId: target.play.commandId,
          ...(row.home && row.status === null && row.tenant_member === true
            ? {
                player: decodeOpaqueId((facts.membership as Row).player_id, "PrincipalId"),
                home: decodeOpaqueId(row.home, "SpaceId"),
                ...(row.clock_principal != null && {
                  clock: {
                    generation: BigInt(String(row.generation)),
                    principalId: decodeOpaqueId(row.clock_principal, "PrincipalId"),
                  },
                }),
                ...(row.word_history != null && {
                  words: {
                    wordHistory: Object.fromEntries(
                      Object.entries(row.word_history).filter(([, value]) => value !== null),
                    ) as WordHistory,
                    passed: decodeUploads(row.uploads),
                    ...(Array.isArray(row.present) && { present: row.present as string[] }),
                    covered: BigInt(String(row.covered)),
                    start: BigInt(String(row.visit_start)),
                  },
                }),
                preparation: await decodeWorldAct<never>(client, { scope, principalId }, row),
              }
            : {}),
        },
      }),
    externalIdentityId: decodeOpaqueId(facts.external_identity_id, "ExternalIdentityId"),
    principalId,
    scope,
    workspace: decodeAuthority(() => workspaceOf(facts.workspace as Row | null)),
    refusal: facts.refusal,
    /** False for a caller with no standing in the scope: a join, a pass or an invitation can give it. */
    stands: !scope || stands(facts),
    /** What `callerWorld` reads. A caller crosses to its place's owner, so it holds only data. */
    memberships: {
      recorded: facts.recorded as Row | null,
      conversation: facts.conversation as Row | null,
      membership: facts.membership as Row | null,
      physical: facts.physical as Row | null,
    },
  };
}

/** Selects the applicable projection once the route has chosen its grant and branch use. */
export function callerWorld(
  { scope, principalId, memberships }: CheckedCaller,
  use: "read" | "command" | "conversation" | "recorded-read" | "usage-callback" | undefined,
  privateEntry: boolean,
) {
  if (!scope) return undefined;
  const key =
    use === "recorded-read"
      ? "recorded"
      : use === "conversation" || use === "usage-callback"
        ? "conversation"
        : "membership";
  return decodeAuthority(
    () =>
      membershipOf(memberships[key], { privateEntry }) ??
      (use === "read" || use === "command"
        ? physicalOf(memberships.physical, principalId, scope, use)
        : undefined),
  );
}
export type CheckedCaller = NonNullable<Awaited<ReturnType<typeof checkCaller>>>;

/**
 * The grants a world's owner holds by default and may delegate: `runtime:mcp-install` (0046) and
 * `runtime:world-purchase` (the owner's decision of 2026-11-26 on issue 329: purchases are the
 * developer's own commerce, and the world's owner is the developer). An actor or system identity
 * never gains them by ownership.
 */
const OWNER_DEFAULT_GRANTS = ["runtime:mcp-install", "runtime:world-purchase"] as const;

/** Reads only committed participation with exact transaction-local scope and forced RLS. */
export class PostgreSqlWorldAuthorizationReader implements WorldAuthorizationPort {
  constructor(private readonly client: PostgreSqlClient) {}
  /** Only physical command and read handlers may use a fork participant. */
  async resolvePhysicalWorld(
    principalId: PrincipalId,
    scope: RuntimeAuthorizationScope,
    access: "read" | "command" = "command",
    metadata?: RuntimeAuthorizationMetadata,
  ) {
    const current = await this.resolveWorld(principalId, scope, metadata);
    if (current !== undefined) return current;
    return read(
      this.client,
      {
        ...attribution(metadata),
        "app.tenant_id": scope.tenantId,
        "app.principal_id": principalId,
      },
      async () => {
        const row = await one(
          this.client,
          "SELECT clockgrove.physical_branch_member($1,$2,$3,$4,$5) AS facts",
          [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, principalId],
        );
        const facts = row?.facts as Record<string, unknown> | null | undefined;
        return physicalOf(facts ?? null, principalId, scope, access);
      },
    );
  }

  async resolveWorld(
    principalId: Parameters<WorldAuthorizationPort["resolveWorld"]>[0],
    scope: RuntimeAuthorizationScope,
    metadata?: RuntimeAuthorizationMetadata,
    inspection?: "recorded-read" | "conversation",
  ) {
    return read(
      this.client,
      {
        ...attribution(metadata),
        "app.principal_id": principalId,
        "app.tenant_id": scope.tenantId,
        "app.world_id": scope.worldId,
        "app.timeline_id": scope.timelineId,
        "app.space_id": scope.spaceId,
      },
      async () => {
        const row = await one(
          this.client,
          "SELECT clockgrove.scoped_play_membership($1,$2,$3,$4,$5,$6) AS membership",
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.spaceId,
            principalId,
            inspection ?? null,
          ],
        );
        return membershipOf(row?.membership as Row | null, metadata);
      },
    );
  }
}

/**
 * The principal's observable scopes through `clockgrove.observable_world_scopes` (0032), which
 * applies the observe grant, revocation, commitment and readiness per row. One indexed read, in
 * byte order of tenant, world, timeline and space.
 */
export class PostgreSqlWorldDirectoryReader {
  constructor(private readonly client: PostgreSqlClient) {}
  async observableScopes(principalId: PrincipalId): Promise<readonly RuntimeAuthorizationScope[]> {
    const { rows } = await this.client.query(
      `WITH caller AS MATERIALIZED (SELECT set_config('app.principal_id',$1,true) AS principal),
       directory AS (SELECT clockgrove.observable_world_scopes() AS scope FROM caller WHERE principal=$1)
       SELECT (scope).tenant_id AS "tenantId", (scope).world_id AS "worldId",
              (scope).timeline_id AS "timelineId", (scope).space_id AS "spaceId"
       FROM directory
       ORDER BY (scope).tenant_id COLLATE "C", (scope).world_id COLLATE "C",
                (scope).timeline_id COLLATE "C", (scope).space_id COLLATE "C"`,
      [principalId],
    );
    return rows.map(decodeBrowserScope);
  }

  async readiness(
    principalId: PrincipalId,
    scope: BrowserScope,
  ): Promise<"ready" | "provisioning" | "failed" | undefined> {
    const row = await one(
      this.client,
      `WITH caller AS MATERIALIZED (SELECT set_config('app.principal_id',$5,true), set_config('app.tenant_id',$1,true))
       SELECT COALESCE(clockgrove.observable_world_readiness($1,$2,$3,$4),
         CASE WHEN left($3,7) = 'branch:' AND
           (clockgrove.physical_branch_member($1,$2,$3,$4,$5)->'grants') ? 'runtime:world-observe'
           THEN 'ready' END) AS readiness FROM caller`,
      [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, principalId],
    );
    const value = row?.readiness;
    if (value === null) return undefined;
    if (value === "ready" || value === "provisioning" || value === "failed") return value;
    throw new Error("malformed world readiness");
  }
}

function attribution(metadata?: RuntimeAuthorizationMetadata): Readonly<Record<string, string>> {
  return metadata === undefined ? {} : { application_name: metadata.correlationId };
}

function ids<Name extends string>(value: unknown, name: Name) {
  if (!Array.isArray(value) || new Set(value).size !== value.length)
    throw new Error("malformed authority");
  return value.map((item) => decodeOpaqueId(item, name));
}
async function one(client: PostgreSqlClient, sql: string, values: readonly unknown[]) {
  const { rows } = await client.query(sql, values);
  if (rows.length !== 1) return undefined;
  const row = rows[0];
  if (typeof row !== "object" || row === null) return undefined;
  return row as Record<string, unknown>;
}
/**
 * A short read-only transaction with its settings installed transaction-locally, all in one
 * statement: each round trip on a direct authority connection is on the request's path.
 */
async function read<T>(
  client: PostgreSqlClient,
  settings: Readonly<Record<string, string>>,
  operation: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await withClientTransaction(client, { begin: "BEGIN READ ONLY", settings }, operation);
  } catch (error) {
    return malformedAuthority(error);
  }
}

function decodeAuthority<T>(decode: () => T) {
  try {
    return decode();
  } catch (error) {
    return malformedAuthority(error);
  }
}

function malformedAuthority(error: unknown): undefined {
  // Malformed durable facts refuse; connection failures are handled at composition.
  if (
    error instanceof Error &&
    (error.name === "ContractDecodeError" || error.message === "malformed authority")
  )
    return undefined;
  throw error;
}

export class PostgreSqlGuestAdmission {
  constructor(private readonly client: PostgreSqlClient) {}

  /**
   * Admits a guest to every space of a live timeline through `admit_world_guest`; 53400 is its cap,
   * 42501 a world or issuer that does not let guests in.
   */
  async admitGuest(
    issuer: string,
    subject: string,
    scope: {
      readonly tenantId: string;
      readonly worldId: string;
      readonly timelineId: string;
      readonly activityOnly?: boolean;
      readonly privateEntry?: boolean;
    },
    entry?: { target: CallerTarget; install: (caller: CheckedCaller) => void },
  ): Promise<
    | { readonly principalId: PrincipalId; readonly personaId: string }
    | "world-full"
    | "not-shared"
    | "guest-signed-in"
  > {
    try {
      const row = await one(
        this.client,
        entry
          ? `${budgetStatement(true, true)} SELECT budget.*, guest.* FROM budget CROSS JOIN guest`
          : guestStatement("$6", "$7"),
        [
          issuer,
          subject,
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          ...(entry
            ? [entry.target.scope.spaceId, null, null, null, entry.target.play!.work]
            : [scope.privateEntry ? "on" : "off", scope.activityOnly ? "on" : "off"]),
        ],
      );
      if (row === undefined) throw new Error("malformed guest admission");
      const principalId = decodeOpaqueId(row.admitted_principal_id, "PrincipalId");
      if (entry) {
        const caller = await decodeEntryPlay(this.client, row, entry.target);
        if (caller?.principalId !== principalId) throw new Error("guest identity mismatch");
        entry.install(caller);
      }
      return {
        principalId,
        personaId: decodeOpaqueId(row.admitted_persona_id, "WorldPersonaId"),
      };
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "53400") return "world-full";
      if (code === "42501" && error instanceof Error && error.message === "guest-signed-in")
        return "guest-signed-in";
      if (code === "42501") return "not-shared";
      throw error;
    }
  }
}
