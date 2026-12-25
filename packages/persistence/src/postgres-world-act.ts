import type {
  RuntimeAuthorizationContext,
  RuntimeAuthorizationScope,
  StoredJournalOutcome,
} from "@clockgrove/application";
import type { CommandId, PrincipalId, WorldModeState } from "@clockgrove/contracts";
import { decodeStoredOutcome } from "./postgres-journal.js";
import { type PostgreSqlClient, withClientStatement } from "./postgres-transaction.js";
import { record, text } from "./postgres-world-command.js";
import { routeOf, type WorldOwnerRoute } from "./postgres-world-owner.js";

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
 * `withClientTransaction` would, and reads under the same row security. A call that fails refuses the act.
 */
export async function askForWorldAct<TResult>(
  client: PostgreSqlClient,
  question: WorldActQuestion,
): Promise<WorldActAnswer<TResult>> {
  const { scope, principalId, commandId } = question;
  const { rows } = await withClientStatement(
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
