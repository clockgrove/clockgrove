import type {
  KeyEncryptionKeys,
  RuntimeAuthorizationContext,
  RuntimeAuthorizationScope,
} from "@clockgrove/application";
import { type CommandId, decodeOpaqueId, type PrincipalId } from "@clockgrove/contracts";
import { decodeStoredOutcome } from "./postgres-journal.js";
import { PostgreSqlPlayerJournalKeys } from "./postgres-player-journal-keys.js";
import {
  authorizedRead,
  type PostgreSqlClient,
  withClientTransaction,
} from "./postgres-transaction.js";
import { record, text } from "./postgres-world-command.js";

/** Why an act that waited was never judged: the world could not take it at its turn. */
export interface WaitingActRefusal {
  readonly code: string;
  readonly reason: string;
}

/** An act to be done once its player is free. */
export interface WaitingAct {
  readonly commandId: CommandId;
  readonly principalId: PrincipalId;
  readonly personaId: string;
  readonly act: string;
  /** Its length, in milliseconds of the world's time. */
  readonly takes: bigint;
  /** Of what the act asks and who asks it: another act under the same id is a reuse. */
  readonly requestHash: string;
  /** The command and who sent it, as its place's owner reads them back. */
  readonly request: unknown;
}

/** One that never got its turn; the owner answers its repeat with the refusal, having no receipt. */
export type RefusedAct = Pick<WaitingAct, "commandId" | "requestHash"> & {
  readonly refusal: WaitingActRefusal;
};

/** An act of a player's that waited, as they read it back. */
export interface WaitedAct {
  readonly commandId: CommandId;
  readonly act: string;
  readonly takes: bigint;
  /** The journal's original command, only for an act that committed. */
  readonly commandBytes?: Uint8Array;
  /** What came of it: its receipt or refusal; undefined while it waits. */
  readonly settled?:
    | { readonly refusal: WaitingActRefusal }
    | { readonly outcome: ReturnType<typeof decodeStoredOutcome<Record<string, unknown>>> };
}

/** Decision: as many as may wait at once, so what came of a full burst can still be read. */
const KEPT_SETTLED = 100;
/** Decision: what a look shows of the acts that were done. A refusal is always shown while kept. */
const SHOWN_DONE = 20;

const refusalOf = (value: unknown): WaitingActRefusal => {
  const refusal = record(value, "waiting act refusal");
  return { code: text(refusal, "code"), reason: text(refusal, "reason") };
};

/**
 * The acts of a place's visitors that wait for an earlier one of theirs (`clockgrove.waiting_acts`),
 * written as the world's own system principal by the place's owner.
 */
export class PostgreSqlWaitingActs {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly authorization: RuntimeAuthorizationContext,
    private readonly scope: RuntimeAuthorizationScope,
  ) {}

  /** What waits in this place, in the order given, and what was refused at its turn. */
  async read(): Promise<{
    readonly waiting: readonly WaitingAct[];
    readonly refused: readonly RefusedAct[];
  }> {
    const rows = await this.query(
      `SELECT command_id, principal_id, persona_id, act, takes::text AS takes, request_hash,
              request, refusal
         FROM clockgrove.waiting_acts
        WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND space_id = $4
          AND (settled_at IS NULL OR refusal IS NOT NULL)
        ORDER BY place`,
    );
    const waiting: WaitingAct[] = [];
    const refused: RefusedAct[] = [];
    for (const row of rows) {
      const commandId = decodeOpaqueId(text(row, "command_id"), "CommandId");
      const requestHash = text(row, "request_hash");
      if (row.refusal !== null)
        refused.push({ commandId, requestHash, refusal: refusalOf(row.refusal) });
      else
        waiting.push({
          commandId,
          principalId: decodeOpaqueId(text(row, "principal_id"), "PrincipalId"),
          personaId: text(row, "persona_id"),
          act: text(row, "act"),
          takes: BigInt(text(row, "takes")),
          requestHash,
          request: row.request,
        });
    }
    return { waiting, refused };
  }

  /**
   * Keeps an act in line. Sent twice, it is kept once: false says its id is already known, here or by
   * a receipt, unless that is the open one of `bytes`, the command as the journal knows it.
   */
  async add(act: WaitingAct, bytes: Uint8Array): Promise<boolean> {
    const { tenantId, worldId, timelineId, spaceId } = this.scope;
    const { rows } = await authorizedRead(
      this.client,
      this.authorization,
      `SELECT caller.tenant, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text, $9::bigint, $10::text, $11::jsonb
        WHERE caller.tenant = $1 AND NOT EXISTS (SELECT 1 FROM clockgrove.command_receipts
                           WHERE tenant_id = caller.tenant AND command_id = $5
                             AND (status <> 'pending' OR command_bytes <> $12::bytea))`,
      [
        tenantId,
        worldId,
        timelineId,
        spaceId,
        act.commandId,
        act.principalId,
        act.personaId,
        act.act,
        act.takes.toString(),
        act.requestHash,
        JSON.stringify(act.request),
        bytes,
      ],
      (read) => `INSERT INTO clockgrove.waiting_acts
         (tenant_id, world_id, timeline_id, space_id, command_id, principal_id, persona_id, act,
          takes, request_hash, request)
       ${read}
       ON CONFLICT (tenant_id, command_id) DO NOTHING RETURNING command_id`,
    );
    return rows.length > 0;
  }

  /** The act has its receipt, or `refusal` says why it never will. Its command is forgotten. */
  async settle(
    { commandId, personaId }: Pick<WaitingAct, "commandId" | "personaId">,
    refusal?: WaitingActRefusal,
  ): Promise<void> {
    await this.query(
      `WITH settled AS (
         UPDATE clockgrove.waiting_acts
            SET request = NULL, settled_at = statement_timestamp(), refusal = $7::jsonb
          WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND space_id = $4
            AND command_id = $5 AND settled_at IS NULL)
       DELETE FROM clockgrove.waiting_acts
        WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND persona_id = $6
          AND settled_at IS NOT NULL
          AND (settled_at < statement_timestamp() - interval '1 day'
            OR place <= (SELECT place FROM clockgrove.waiting_acts
                          WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3
                            AND persona_id = $6 AND settled_at IS NOT NULL
                          ORDER BY place DESC OFFSET ${KEPT_SETTLED} LIMIT 1))`,
      commandId,
      personaId,
      refusal === undefined ? null : JSON.stringify(refusal),
    );
  }

  private async query(statement: string, ...values: readonly (string | Uint8Array | null)[]) {
    const { tenantId, worldId, timelineId, spaceId } = this.scope;
    const { rows } = await withClientTransaction(
      this.client,
      { authorization: this.authorization },
      () => this.client.query(statement, [tenantId, worldId, timelineId, spaceId, ...values]),
    );
    return rows.map((row) => record(row, "waiting act"));
  }
}

export const waitedActsSql = (
  tenant: string,
  persona: string,
  bytes: string,
) => `SELECT command_id, act, takes, refusal, status, result, attribution, sealed_hash, ${bytes} FROM (
         SELECT waited.command_id, waited.act, waited.takes::text AS takes, waited.refusal,
                waited.place, CASE WHEN receipt.command_sealed THEN receipt.request_hash END AS sealed_hash, receipt.command_bytes, receipt.status, receipt.result, receipt.attribution,
                row_number() OVER (PARTITION BY receipt.status = 'committed'
                                   ORDER BY waited.place DESC) AS nth
           FROM clockgrove.waiting_acts AS waited
           LEFT JOIN clockgrove.command_receipts AS receipt
             ON receipt.tenant_id = waited.tenant_id AND receipt.command_id = waited.command_id
            -- A receipt under this id from anywhere else is another command's. Private worlds of one
            -- pack have the same places, so the place alone does not tell.
            AND receipt.target_address->>'worldId' = waited.world_id
            AND receipt.target_address->>'timelineId' = waited.timeline_id
            AND receipt.routed_space_id = waited.space_id
            AND receipt.status IN ('committed', 'rejected')
          WHERE waited.tenant_id = ${tenant} AND waited.world_id = $2 AND waited.timeline_id = $3
            AND waited.persona_id = ${persona}) AS known
        WHERE status IS DISTINCT FROM 'committed' OR nth <= ${SHOWN_DONE}
        ORDER BY place`;

/** A player's own acts that wait, and what came of those that waited, in the order given. */
export async function readWaitedActs(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Pick<RuntimeAuthorizationScope, "tenantId" | "worldId" | "timelineId"> & {
    readonly personaId: string;
  },
  keys?: () => Promise<KeyEncryptionKeys>,
): Promise<readonly WaitedAct[]> {
  const { rows } = await withClientTransaction(client, { authorization }, () =>
    client.query(waitedActsSql("$1", "$4", "command_bytes"), [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.personaId,
    ]),
  );
  return openWaitedActs(client, authorization, scope.worldId, rows, keys);
}

export async function openWaitedActs(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  worldId: RuntimeAuthorizationScope["worldId"],
  rows: readonly unknown[],
  keys?: () => Promise<KeyEncryptionKeys>,
) {
  const sealed = rows
    .map((value) => record(value, "waited act"))
    .filter((row) => row.sealed_hash != null);
  if (!sealed.length) return decodeWaitedActs(rows);
  if (!keys) throw new Error("Missing player journal keys for settled acts");
  const opened = await withClientTransaction(client, { authorization }, async () =>
    new PostgreSqlPlayerJournalKeys(client, await keys()).authenticatedCommands(
      { ...authorization, worldId },
      sealed.map((row) => {
        const envelope =
          typeof row.encoded_bytes === "string"
            ? Buffer.from(row.encoded_bytes, "base64")
            : row.command_bytes;
        if (!(envelope instanceof Uint8Array)) throw new TypeError("Missing sealed act");
        return {
          command: decodeOpaqueId(text(row, "command_id"), "CommandId"),
          envelope,
          digest: row.sealed_hash,
        };
      }),
    ),
  );
  let index = 0;
  return decodeWaitedActs(
    rows.map((value) => {
      const row = record(value, "waited act");
      return row.sealed_hash == null
        ? row
        : { ...row, sealed_hash: null, encoded_bytes: null, command_bytes: opened[index++] };
    }),
  );
}

export function decodeWaitedActs(rows: readonly unknown[]): readonly WaitedAct[] {
  return rows.map((value) => {
    const row = record(value, "waited act");
    if (row.sealed_hash != null) throw new TypeError("Unauthenticated sealed act");
    const bytes =
      typeof row.encoded_bytes === "string"
        ? Buffer.from(row.encoded_bytes, "base64")
        : row.command_bytes;
    const settled =
      row.refusal !== null
        ? { refusal: refusalOf(row.refusal) }
        : row.status !== null
          ? { outcome: decodeStoredOutcome<Record<string, unknown>>(row) }
          : undefined;
    return {
      commandId: decodeOpaqueId(text(row, "command_id"), "CommandId"),
      act: text(row, "act"),
      takes: BigInt(text(row, "takes")),
      ...(settled && { settled }),
      ...(row.status === "committed" && bytes instanceof Uint8Array && { commandBytes: bytes }),
    };
  });
}
