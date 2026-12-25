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
  /** A command this one needs committed first (a refund's grant): its receipt is answered too. */
  readonly neededCommandId?: CommandId;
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
      /** The needed command's receipt: the bytes first accepted, and whether it was committed. */
      readonly needed?: { readonly commandBytes: Uint8Array; readonly committed: boolean };
      /** This and the rest are read only for an act without an `outcome`, which else is its answer. */
      readonly ready: boolean;
      readonly mode: WorldModeState;
      /** Where the act goes; absent, the space has no one stored place: `route` says what to answer. */
      readonly place?: WorldOwnerRoute & { readonly revision: bigint };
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
    "SELECT * FROM clockgrove.prepare_world_act($1, $2, $3, $4, $5, $6, $7, $8::bytea, $9, $10)",
    [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.spaceId,
      principalId,
      question.externalIdentityId ?? null,
      commandId,
      question.commandBytes ?? null,
      question.neededCommandId ?? null,
      question.correlationId ?? null,
    ],
  );
  let rows: readonly unknown[];
  try {
    ({ rows } = await asked);
  } catch (error) {
    if (!(await beforeUpgrade(client, error))) throw error;
    return askApart(client, question);
  }
  const row = record(rows[0], "world act preparation");
  if (row.tenant_member !== true) return { tenantMember: false };
  return {
    tenantMember: true,
    ...(typeof row.standing === "string" ? { standing: row.standing } : {}),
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
    ...(row.partition_id === null || rows.length !== 1
      ? {}
      : { place: { ...routeOf(row), revision: BigInt(text(row, "revision")) } }),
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

/** The same questions one by one, without the place: whoever needs it then asks for it. */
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
  const receipt = await receiptOfCommand(commandId, question.commandBytes);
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
      : await withClientTransaction(client, { authorization }, () => worldMode(client, scope)),
  };
}
