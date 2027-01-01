import {
  NO_PRIVACY_CEILING,
  type RuntimeAuthorizationContext,
  type RuntimeAuthorizationScope,
  type StoredJournalOutcome,
} from "@clockgrove/application";
import type { CommandId, PrincipalId, WorldModeState } from "@clockgrove/contracts";
import type { PlayerMention } from "./postgres-actor-documents.js";
import { decodeStoredOutcome, PostgreSqlJournal } from "./postgres-journal.js";
import { heldContent, type PackIdentity } from "./postgres-pack-content.js";
import { wordWarningSql } from "./postgres-referee.js";
import {
  type PostgreSqlClient,
  withClientStatement,
  withClientTransaction,
} from "./postgres-transaction.js";
import { record, text } from "./postgres-world-command.js";
import { worldMode } from "./postgres-world-modes.js";
import {
  PostgreSqlWorldOwnerReader,
  routeOf,
  type WorldOwnerRoute,
} from "./postgres-world-owner.js";

/** Who asks what for one world act. */
export interface WorldActQuestion {
  readonly words?: boolean;
  readonly confirm?: string;
  readonly scope: RuntimeAuthorizationScope;
  readonly principalId: PrincipalId;
  readonly correlationId?: RuntimeAuthorizationContext["correlationId"];
  /** The caller's external identity: with it, `standing` is answered (issue 1970). */
  readonly externalIdentityId?: string;
  /** Absent, no receipt is looked up: the act's own answer waits until its caller is authorized. */
  readonly commandId?: CommandId;
  /** The act's accepted bytes: only a receipt that decided exactly these is answered. */
  readonly commandBytes?: Uint8Array;
  /** A command this one needs committed first (a refund's grant): its receipt is answered too. */
  readonly neededCommandId?: CommandId;
  /** The personal-details judge's call for the act's text: its admission is asked for too. */
  readonly judgeCall?: string;
  /** The kinds of installed resource to read too, `[]` for all; absent, none. */
  readonly resourceKinds?: readonly string[];
}

/** One of the installed pack's resources, as its author wrote it. */
export interface WorldActResource {
  readonly kind: string;
  readonly path: string;
  readonly content: Uint8Array;
}

/** Who a branch's fork lets the caller be there, while the live world still does. */
export interface BranchMember {
  readonly membership: string;
  readonly persona: string;
  readonly grants: readonly string[];
}

/** A command ID's receipt: the bytes first accepted, and the answer once it is decided. */
export interface WorldActReceipt<TResult> {
  readonly commandBytes: Uint8Array;
  readonly outcome?: StoredJournalOutcome<TResult>;
}

/** Trusted, transient result of this caller's preparation, never part of a command receipt. */
export interface ActInstallation extends PackIdentity {
  readonly tenantId: RuntimeAuthorizationScope["tenantId"];
  readonly worldId: RuntimeAuthorizationScope["worldId"];
  readonly principalId: PrincipalId;
  readonly shopQuoteSalt?: string;
}

export interface PendingWords {
  readonly hash?: string;
  readonly commandId?: string;
  readonly prepared: unknown;
  readonly answer: import("@clockgrove/application").RefereeAnswer | null;
}
export type WorldActAnswer<TResult> =
  | { readonly tenantMember: false }
  | {
      readonly tenantMember: true;
      readonly installation?: ActInstallation;
      /** The caller's membership stamp (issue 1970); absent, nothing is remembered. */
      readonly standing?: string;
      readonly receipt?: WorldActReceipt<TResult>;
      readonly pendingWords?: PendingWords;
      /** The needed command's receipt: the bytes first accepted, and whether it was committed. */
      readonly needed?: { readonly commandBytes: Uint8Array; readonly committed: boolean };
      /** This and the rest are read only for an act without an `outcome`, which else is its answer. */
      readonly ready: boolean;
      readonly mode: WorldModeState;
      /** Where the act goes; absent, the space has no one stored place: `route` says what to answer. */
      readonly place?: WorldOwnerRoute & { readonly revision: bigint };
      /** Only the starter and invitees may play. Asked for judged text. */
      readonly invitedPlayers?: boolean;
      readonly watchedEntry?: boolean;
      /** The timeline's stored kind. */
      readonly timelineKind?: string;
      /** On a branch, the caller as `physical_branch_member` has it; absent, no member. */
      readonly branchMember?: BranchMember;
      /** A judged act with no visible visitors needs no further lookup. */
      readonly players?: readonly PlayerMention[];
      /** `admit_space_usage`'s row for `judgeCall`; absent, it was not asked or did not answer. */
      readonly admission?: Readonly<Record<string, unknown>>;
      /** The resources asked for; absent, none were or the pack has none. */
      readonly resources?: readonly WorldActResource[];
    };

/**
 * Everything an act asks before it reaches its place (issue 2051), in one statement and so one round
 * trip: `clockgrove.prepare_world_act` installs the caller for its own transaction, as
 * `withClientTransaction` would, and reads under the same row security. A call that fails refuses
 * the act, except on a database not yet upgraded to have the function (`beforeUpgrade`).
 */
export async function askForWorldAct<TResult>(
  client: PostgreSqlClient,
  question: WorldActQuestion,
): Promise<WorldActAnswer<TResult>> {
  const { scope, principalId, commandId } = question;
  const asked = withClientStatement(
    client,
    // Correlate with the invoker function so its transaction-local caller is installed first.
    // Pass NULL for resource kinds: screening also uses the shared pack reader.
    `SELECT act.*, (SELECT jsonb_build_object(
       'pack_id', pack_id, 'pack_version', pack_version, 'content_hash', content_hash,
       'shop_quote_salt', shop_quote_salt)
       FROM clockgrove_birth.pack_installations
       WHERE act.tenant_member AND act.status IS NULL AND tenant_id=$1 AND world_id=$2) AS installation${
         question.words
           ? `,
      CASE WHEN act.tenant_member AND act.status IS NULL THEN
        CASE WHEN $12::text IS NOT NULL THEN (${wordWarningSql("$12")})
        ELSE (SELECT jsonb_build_object('prepared',referee_dispatch->'prepared','answer',referee_answer)
           FROM clockgrove.command_receipts
          WHERE tenant_id=$1 AND command_id=$7 AND command_bytes=$8 AND status='pending'
            AND referee_dispatch->>'principalId'=$5) END END AS pending_words`
           : ""
       }
     FROM clockgrove.prepare_world_act($1, $2, $3, $4, $5, $6, $7, $8::bytea, $9, $10, $11, NULL::text[]) AS act`,
    [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.spaceId,
      principalId,
      question.externalIdentityId ?? null,
      commandId ?? null,
      question.commandBytes ?? null,
      question.neededCommandId ?? null,
      question.correlationId ?? null,
      question.judgeCall ?? null,
      ...(question.words ? [question.confirm ?? null] : []),
    ],
  );
  let rows: readonly unknown[];
  try {
    ({ rows } = await asked);
  } catch (error) {
    if (!(await beforeUpgrade(client, error))) throw error;
    return askApart(client, question);
  }
  return decodeWorldAct<TResult>(client, question, rows[0]);
}

/** Both direct preparation and the play door select the same act and installation columns. */
export async function decodeWorldAct<TResult>(
  client: PostgreSqlClient,
  question: WorldActQuestion,
  value: unknown,
): Promise<WorldActAnswer<TResult>> {
  const { scope, principalId } = question;
  const row = record(value, "world act preparation");
  if (row.tenant_member !== true) return { tenantMember: false };
  const identity =
    row.installation == null ? undefined : record(row.installation, "act installation");
  const installation = identity && {
    tenantId: scope.tenantId,
    worldId: scope.worldId,
    principalId,
    packId: text(identity, "pack_id"),
    packVersion: text(identity, "pack_version"),
    contentHash: text(identity, "content_hash"),
    ...(identity.shop_quote_salt != null && { shopQuoteSalt: text(identity, "shop_quote_salt") }),
  };
  const kinds = question.resourceKinds;
  let resources: readonly WorldActResource[] | undefined;
  if (installation && kinds) {
    const content = heldContent(installation.contentHash);
    resources = content
      ? content.resources
          .filter((r) => !kinds.length || kinds.includes(r.kind))
          .map(({ kind, path, content }) => ({ kind, path, content: content.slice() }))
      : (
          await new PostgreSqlWorldOwnerReader(client).installedResources(
            { tenantId: scope.tenantId, principalId, privacyCeiling: NO_PRIVACY_CEILING },
            scope,
            kinds.length ? kinds : undefined,
          )
        ).resources;
  }
  return {
    tenantMember: true,
    ...(typeof row.standing === "string" ? { standing: row.standing } : {}),
    ...(row.pending_words && typeof row.pending_words === "object"
      ? { pendingWords: row.pending_words as PendingWords }
      : {}),
    ...(row.status === null ? {} : { receipt: receiptOf<TResult>(row) }),
    ...(row.needed_status === null
      ? {}
      : {
          needed: {
            commandBytes: bytesOf(row.needed_command_bytes),
            committed: row.needed_status === "committed",
          },
        }),
    ready: row.ready === true,
    mode: {
      mode: (row.mode ?? "active") as WorldModeState["mode"],
      reason: typeof row.reason === "string" ? row.reason : null,
    },
    ...(row.partition_id === null
      ? {}
      : { place: { ...routeOf(row), revision: BigInt(text(row, "revision")) } }),
    // Only an explicit negative rules out unjoined observers.
    ...(question.judgeCall !== undefined && { watchedEntry: row.watched_entry !== false }),
    ...(typeof row.invited_players === "boolean" ? { invitedPlayers: row.invited_players } : {}),
    ...(typeof row.timeline_kind === "string" ? { timelineKind: row.timeline_kind } : {}),
    ...(row.branch_member === null ? {} : { branchMember: row.branch_member as BranchMember }),
    ...(question.judgeCall !== undefined &&
    row.ready === true &&
    row.status === null &&
    (row.player_mentions === null || Array.isArray(row.player_mentions))
      ? { players: (row.player_mentions ?? []) as PlayerMention[] }
      : {}),
    ...(row.admission === null ? {} : { admission: record(row.admission, "usage admission") }),
    ...(installation && { installation }),
    ...(resources?.length && { resources }),
  };
}

function receiptOf<TResult>(row: Readonly<Record<string, unknown>>): WorldActReceipt<TResult> {
  return {
    commandBytes: bytesOf(row.command_bytes),
    ...(row.status === "committed" || row.status === "rejected"
      ? { outcome: decodeStoredOutcome<TResult>(row) }
      : {}),
  };
}

function bytesOf(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array))
    throw new TypeError("PostgreSQL returned malformed command bytes");
  return new Uint8Array(value);
}

/**
 * Whether `error` is the missing function of a database that has not run this change's upgrade: the
 * Worker may serve one (`schema-upgrade.journey.postgres.test.ts`). The upgrade also leaves
 * `answers_world_acts`, so once it has run a missing function is a failure like any other.
 */
async function beforeUpgrade(client: PostgreSqlClient, error: unknown): Promise<boolean> {
  if ((error as { readonly code?: unknown } | null)?.code !== "42883") return false;
  const { rows } = await withClientStatement(
    client,
    "SELECT to_regprocedure('clockgrove.answers_world_acts()') IS NULL AS before",
    [],
  );
  return record(rows[0], "world act upgrade").before === true;
}

/** The same questions one by one, without the place and what is read or admitted for the act's text:
 * whoever needs those then asks for them. */
async function askApart<TResult>(
  client: PostgreSqlClient,
  question: WorldActQuestion,
): Promise<WorldActAnswer<TResult>> {
  const { scope, principalId, commandId, neededCommandId, correlationId } = question;
  const authorization = {
    tenantId: scope.tenantId,
    principalId,
    ...(correlationId === undefined ? {} : { correlationId }),
    privacyCeiling: NO_PRIVACY_CEILING,
  };
  const reader = new PostgreSqlWorldOwnerReader(client);
  const { tenantMember, standing } = await reader.callerStanding(
    authorization,
    scope,
    question.externalIdentityId,
  );
  if (!tenantMember) return { tenantMember: false };
  const journal = new PostgreSqlJournal(client);
  const receiptOfCommand = async (id: CommandId, accepted?: Uint8Array) => {
    const commandBytes = accepted ?? (await journal.storedCommandBytes(authorization, id));
    if (commandBytes === undefined) return undefined;
    const outcome = await journal.storedOutcome<TResult>(authorization, id, commandBytes);
    if (outcome === undefined) return accepted === undefined ? { commandBytes } : undefined;
    return { commandBytes, outcome };
  };
  const needed =
    neededCommandId === undefined ? undefined : await receiptOfCommand(neededCommandId);
  const receipt =
    commandId === undefined ? undefined : await receiptOfCommand(commandId, question.commandBytes);
  const decided = receipt !== undefined && "outcome" in receipt;
  return {
    tenantMember,
    ...(standing === undefined ? {} : { standing }),
    ...(receipt === undefined ? {} : { receipt }),
    ...(needed === undefined
      ? {}
      : {
          needed: {
            commandBytes: needed.commandBytes,
            committed: "outcome" in needed && needed.outcome?.status === "committed",
          },
        }),
    ready: !decided && (await reader.isReady(authorization, scope)),
    mode: decided
      ? { mode: "active", reason: null }
      : await withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, () =>
          worldMode(client, scope),
        ),
  };
}
