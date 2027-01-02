import type {
  KeyEncryptionKeys,
  RuntimeAuthorizationContext,
  RuntimeAuthorizationScope,
} from "@clockgrove/application";
import { AuthorizationRefusedError, WaitingActTakenBackError } from "@clockgrove/application";
import { type CommandId, decodeOpaqueId, type PrincipalId } from "@clockgrove/contracts";
import { decodeStoredOutcome } from "./postgres-journal.js";
import { PostgreSqlPlayerJournalKeys } from "./postgres-player-journal-keys.js";
import {
  authorizedRead,
  installAuthorization,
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

const INSERT_WAITING = `INSERT INTO clockgrove.waiting_acts
         (tenant_id, world_id, timeline_id, space_id, command_id, principal_id, persona_id, act,
          takes, request_hash, request)`;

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
    private readonly playerKeys?: () => Promise<KeyEncryptionKeys>,
  ) {}

  /** What waits in this place, in the order given, and what was refused at its turn. */
  async read(): Promise<{
    readonly waiting: readonly WaitingAct[];
    readonly refused: readonly RefusedAct[];
  }> {
    const rows = await this.query(
      `SELECT command_id, principal_id, persona_id, act, takes::text AS takes, request_hash,
              CASE WHEN (SELECT encrypted_player_journal FROM clockgrove.worlds WHERE tenant_id=$1 AND world_id=$2) IS FALSE THEN request END AS request, refusal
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
    return (await this.enqueue(act, bytes)) !== undefined;
  }

  /** An ordinary world keeps the act in one statement, which writes nothing in a sealed one. */
  async enqueue(act: WaitingAct, bytes: Uint8Array): Promise<WaitingAct | undefined> {
    const { tenantId, worldId, timelineId, spaceId } = this.scope;
    const kept = await authorizedRead(
      this.client,
      this.authorization,
      `SELECT caller.tenant, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text, $9::bigint, $10::text, $11::jsonb
         FROM clockgrove.worlds AS world
        WHERE caller.tenant = $1 AND world.tenant_id = caller.tenant AND world.world_id = $2
          AND NOT world.encrypted_player_journal
          AND NOT EXISTS (SELECT 1 FROM clockgrove.command_receipts
                           WHERE tenant_id = caller.tenant AND command_id = $5
                             AND (status <> 'pending' OR command_bytes <> $12::bytea))`,
      [tenantId, worldId, timelineId, spaceId, ...this.waitingRow(act, act.request), bytes],
      (read) => `${INSERT_WAITING} ${read}
       ON CONFLICT (tenant_id, command_id) DO NOTHING RETURNING command_id`,
    );
    if (kept.rows.length) return act;
    // Already known, or a sealed world. A world never changes the format of its journal.
    const world = await this.query(
      `SELECT encrypted_player_journal AS sealed FROM clockgrove.worlds
        WHERE tenant_id = $1 AND world_id = $2 AND $3::text IS NOT NULL AND $4::text IS NOT NULL`,
    );
    const { sealed } = record(world[0], "waiting world");
    if (typeof sealed !== "boolean") throw new TypeError("Missing journal policy");
    return sealed ? this.enqueueSealed(act, bytes) : undefined;
  }

  /** The owner keeps only metadata in memory for a sealed request. */
  private async enqueueSealed(act: WaitingAct, bytes: Uint8Array): Promise<WaitingAct | undefined> {
    const { tenantId, worldId, timelineId, spaceId } = this.scope;
    return withClientTransaction(this.client, { authorization: this.authorization }, async () => {
      const { keys, player } = await this.asPlayer(act);
      // Serialize with prepareCommand, then inspect the receipt in a fresh snapshot.
      await this.client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('player-command/' || $1 || '/' || $2, 0))",
        [tenantId, act.commandId],
      );
      const previous = await this.client.query(
        `SELECT command_sealed, command_bytes, request_hash, status, target_address->>'worldId' AS world_id
           FROM clockgrove.command_receipts WHERE tenant_id=$1 AND command_id=$2`,
        [tenantId, act.commandId],
      );
      if (previous.rows.length) {
        const row = record(previous.rows[0], "waiting receipt");
        if (
          row.status !== "pending" ||
          row.world_id !== worldId ||
          !row.command_sealed ||
          !(row.command_bytes instanceof Uint8Array)
        )
          return undefined;
        await keys.authenticatedCommand(
          player,
          act.commandId,
          row.command_bytes,
          row.request_hash,
          bytes,
        );
      }
      const request = await keys.sealWaiting(player, this.binding(act), act.request);
      await installAuthorization(this.client, this.authorization);
      const { rows } = await this.client.query(
        `${INSERT_WAITING} VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
         ON CONFLICT (tenant_id, command_id) DO NOTHING RETURNING command_id`,
        [tenantId, worldId, timelineId, spaceId, ...this.waitingRow(act, request)],
      );
      return rows.length ? { ...act, request: null } : undefined;
    });
  }

  private waitingRow(act: WaitingAct, request: unknown) {
    return [
      act.commandId,
      act.principalId,
      act.personaId,
      act.act,
      act.takes.toString(),
      act.requestHash,
      JSON.stringify(request),
    ] as const;
  }

  /** Recheck the queue and membership at the turn, including after owner recovery. */
  async resume(act: WaitingAct): Promise<WaitingAct> {
    const { tenantId, worldId, timelineId, spaceId } = this.scope;
    return withClientTransaction(this.client, { authorization: this.authorization }, async () => {
      const result = await this.client.query(
        `SELECT request->>'sealed' AS sealed FROM clockgrove.waiting_acts
          WHERE (tenant_id,world_id,timeline_id,space_id,command_id,principal_id,persona_id,request_hash)
           = ($1,$2,$3,$4,$5,$6,$7,$8) AND settled_at IS NULL`,
        [
          tenantId,
          worldId,
          timelineId,
          spaceId,
          act.commandId,
          act.principalId,
          act.personaId,
          act.requestHash,
        ],
      );
      if (!result.rows.length) throw new WaitingActTakenBackError();
      const sealed = text(record(result.rows[0], "waiting request"), "sealed");
      const { keys, player } = await this.asPlayer(act);
      const request = await keys.openWaiting(player, this.binding(act), sealed);
      if (request === undefined) throw new AuthorizationRefusedError("Waiting player unavailable");
      return { ...act, request };
    });
  }

  private binding(act: WaitingAct) {
    const { tenantId, worldId, timelineId, spaceId } = this.scope;
    return JSON.stringify([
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
    ]);
  }

  private async asPlayer(act: WaitingAct) {
    const { tenantId, worldId } = this.scope;
    if (
      this.authorization.tenantId !== tenantId ||
      this.authorization.principalId !== "system:world:" + worldId
    )
      throw new AuthorizationRefusedError("Waiting owner required");
    if (!this.playerKeys) throw new Error("Missing waiting player keyring");
    const player = { tenantId, worldId, principalId: act.principalId };
    await installAuthorization(this.client, {
      ...player,
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
    });
    return { player, keys: new PostgreSqlPlayerJournalKeys(this.client, await this.playerKeys()) };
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
