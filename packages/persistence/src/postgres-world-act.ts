import {
  NO_PRIVACY_CEILING,
  type RuntimeAuthorizationContext,
  type RuntimeAuthorizationScope,
  type StoredJournalOutcome,
} from "@clockgrove/application";
import type { CommandId, PrincipalId, WorldModeState } from "@clockgrove/contracts";
import { decodeStoredOutcome, PostgreSqlJournal } from "./postgres-journal.js";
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
  readonly scope: RuntimeAuthorizationScope;
  readonly principalId: PrincipalId;
  readonly correlationId?: RuntimeAuthorizationContext["correlationId"];
  /** The caller's external identity: with it, `standing` is answered (issue 1970). */
  readonly externalIdentityId?: string;
  readonly commandId: CommandId;
  /** The act's accepted bytes: only a receipt that decided exactly these is answered. */
  readonly commandBytes?: Uint8Array;
}

/** A command ID's receipt: the bytes first accepted, and the answer once it is decided. */
export interface WorldActReceipt<TResult> {
  readonly commandBytes: Uint8Array;
  readonly outcome?: StoredJournalOutcome<TResult>;
}

export type WorldActAnswer<TResult> =
  | { readonly tenantMember: false }
  | {
      readonly tenantMember: true;
      /** The caller's membership stamp (issue 1970); absent, nothing is remembered. */
      readonly standing?: string;
      readonly receipt?: WorldActReceipt<TResult>;
      readonly ready: boolean;
      readonly mode: WorldModeState;
      /** Where the act goes; absent, the space has no one stored place: `route` says what to answer. */
      readonly place?: WorldOwnerRoute & { readonly revision: bigint };
    };

/**
 * Everything an act asks before it reaches its place (issue 2051), in one statement and so one round
 * trip: `clockgrove.prepare_world_act` installs the caller for its own transaction, as
 * `withClientTransaction` would, and reads under the same row security.
 */
export async function askForWorldAct<TResult>(
  client: PostgreSqlClient,
  question: WorldActQuestion,
): Promise<WorldActAnswer<TResult>> {
  const { scope, principalId, commandId } = question;
  let rows: readonly unknown[];
  try {
    ({ rows } = await withClientStatement(
      client,
      "SELECT * FROM clockgrove.prepare_world_act($1, $2, $3, $4, $5, $6, $7, $8::bytea, $9)",
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.spaceId,
        principalId,
        question.externalIdentityId ?? null,
        commandId,
        question.commandBytes ?? null,
        question.correlationId ?? null,
      ],
    ));
  } catch (error) {
    // Code deployed ahead of its schema upgrade (docs/runbooks/database.md, "Schema upgrades") finds
    // no such function: the act then asks its questions apart. Every other failure refuses it.
    if ((error as { readonly code?: unknown } | null)?.code !== "42883") throw error;
    return askApart(client, question);
  }
  const row = record(rows[0], "world act preparation");
  if (row.tenant_member !== true) return { tenantMember: false };
  return {
    tenantMember: true,
    ...(typeof row.standing === "string" ? { standing: row.standing } : {}),
    ...(row.status === null ? {} : { receipt: receiptOf<TResult>(row) }),
    ready: row.ready === true,
    mode: {
      mode: (row.mode ?? "active") as WorldModeState["mode"],
      reason: typeof row.reason === "string" ? row.reason : null,
    },
    ...(row.partition_id === null || rows.length !== 1
      ? {}
      : { place: { ...routeOf(row), revision: BigInt(text(row, "revision")) } }),
  };
}

function receiptOf<TResult>(row: Readonly<Record<string, unknown>>): WorldActReceipt<TResult> {
  if (!(row.command_bytes instanceof Uint8Array))
    throw new TypeError("PostgreSQL returned malformed command bytes");
  return {
    commandBytes: new Uint8Array(row.command_bytes),
    ...(row.status === "committed" || row.status === "rejected"
      ? { outcome: decodeStoredOutcome<TResult>(row) }
      : {}),
  };
}

/** The same questions one by one, without the place: whoever needs it then asks for it. */
async function askApart<TResult>(
  client: PostgreSqlClient,
  question: WorldActQuestion,
): Promise<WorldActAnswer<TResult>> {
  const { scope, principalId, commandId, correlationId } = question;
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
  const commandBytes =
    question.commandBytes ?? (await journal.storedCommandBytes(authorization, commandId));
  const outcome =
    commandBytes && (await journal.storedOutcome<TResult>(authorization, commandId, commandBytes));
  const receipt =
    commandBytes !== undefined && (outcome !== undefined || question.commandBytes === undefined)
      ? { commandBytes, ...(outcome === undefined ? {} : { outcome }) }
      : undefined;
  return {
    tenantMember,
    ...(standing === undefined ? {} : { standing }),
    ...(receipt === undefined ? {} : { receipt }),
    ready: await reader.isReady(authorization, scope),
    mode: await withClientTransaction(client, { authorization }, () => worldMode(client, scope)),
  };
}
