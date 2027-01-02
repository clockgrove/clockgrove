import {
  type KeyEncryptionKeys,
  NO_PRIVACY_CEILING,
  type RuntimeAuthorizationContext,
  type RuntimeAuthorizationScope,
  type StoredJournalOutcome,
} from "@clockgrove/application";
import {
  type CommandId,
  CommandIdempotencyInvariantError,
  decodeOpaqueId,
  type PrincipalId,
  type WorldModeState,
} from "@clockgrove/contracts";
import type { PlayerMention } from "./postgres-actor-documents.js";
import { decodeStoredOutcome } from "./postgres-journal.js";
import { heldContent, type PackIdentity } from "./postgres-pack-content.js";
import { PostgreSqlPlayerJournalKeys } from "./postgres-player-journal-keys.js";
import { wordWarningSql } from "./postgres-referee.js";
import {
  type PostgreSqlClient,
  withClientStatement,
  withClientTransaction,
} from "./postgres-transaction.js";
import { record, text } from "./postgres-world-command.js";
import {
  PostgreSqlWorldOwnerReader,
  routeOf,
  type WorldOwnerRoute,
} from "./postgres-world-owner.js";

/** Who asks what for one world act. */
export interface WorldActQuestion {
  readonly playerAccess?:
    | (() => Promise<{ authorization: RuntimeAuthorizationContext; keys: KeyEncryptionKeys }>)
    | undefined;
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
 * the act.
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
            || CASE WHEN command_sealed THEN jsonb_build_object(
              'sealed',encode(command_bytes,'hex'),'digest',request_hash) ELSE '{}'::jsonb END
           FROM clockgrove.command_receipts
          WHERE tenant_id=$1 AND command_id=$7 AND status='pending'
            AND CASE WHEN command_sealed THEN request_hash='sha256:'||encode(sha256($8::bytea),'hex')
                     ELSE command_bytes=$8 END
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
  const { rows } = await asked;
  return decodeWorldAct<TResult>(client, question, rows[0]);
}

/** Both direct preparation and the play door select the same act and installation columns. */
export async function decodeWorldAct<TResult>(
  client: PostgreSqlClient,
  question: WorldActQuestion,
  value: unknown,
): Promise<WorldActAnswer<TResult>> {
  const { scope, principalId } = question;
  const row = { ...record(value, "world act preparation") };
  if (row.tenant_member !== true) return { tenantMember: false };
  // The play door only consumes fresh acts. A sealed retry needs the original
  // player key even if the stored result already decides the entire act.
  const pending =
    row.pending_words == null ? undefined : record(row.pending_words, "pending words");
  if (row.sealed_hash != null || row.needed_sealed_hash != null || pending?.sealed != null) {
    const access = await question.playerAccess?.();
    if (
      !access ||
      access.authorization.tenantId !== scope.tenantId ||
      access.authorization.principalId !== principalId
    ) {
      const id = question.commandId ?? question.neededCommandId;
      if (!id) throw new TypeError("Missing sealed command id");
      throw new CommandIdempotencyInvariantError(id);
    }
    const { authorization, keys } = access;
    const journalKeys = new PostgreSqlPlayerJournalKeys(client, keys);
    await withClientTransaction(client, { authorization }, async () => {
      async function open(
        id: CommandId | undefined,
        envelope: unknown,
        digest: unknown,
        expected?: Uint8Array,
      ) {
        if (!id) throw new TypeError("Missing sealed command id");
        return journalKeys.authenticatedCommand(
          { ...authorization, worldId: scope.worldId },
          id,
          bytesOf(envelope),
          digest,
          expected,
        );
      }
      if (row.sealed_hash != null)
        row.command_bytes = await open(
          question.commandId,
          row.command_bytes,
          row.sealed_hash,
          question.commandBytes,
        );
      if (row.needed_sealed_hash != null)
        row.needed_command_bytes = await open(
          question.neededCommandId,
          row.needed_command_bytes,
          row.needed_sealed_hash,
        );
      if (pending?.sealed != null) {
        const warning = question.confirm !== undefined;
        const id = warning ? decodeOpaqueId(question.confirm, "CommandId") : question.commandId;
        if (!id) throw new TypeError("Missing sealed dispatch id");
        await open(
          id,
          Buffer.from(text(pending, "sealed"), "hex"),
          pending.digest,
          warning ? undefined : question.commandBytes,
        );
        row.pending_words = {
          ...(warning && { commandId: id, hash: pending.hash }),
          ...(await journalKeys.openReferee(
            { ...authorization, worldId: scope.worldId },
            id,
            pending,
          )),
        };
      }
    });
  }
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
