import type { KeyEncryptionKeys, RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  type CommandId,
  CommandIdempotencyInvariantError,
  type EventId,
  type WorldId,
} from "@clockgrove/contracts";
import { generateDataKey, openArtifact, sealArtifact } from "./artifact-crypto.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { sha256Hex } from "./r2-bucket.js";

type Player = Pick<RuntimeAuthorizationContext, "tenantId" | "principalId"> & {
  readonly worldId: WorldId;
};

function keyContext(player: Player, kek: string) {
  return new TextEncoder().encode(
    JSON.stringify([
      "player-journal-key",
      player.tenantId,
      player.worldId,
      player.principalId,
      kek,
    ]),
  );
}

function commandContext(command: CommandId) {
  return new TextEncoder().encode(JSON.stringify(["player-journal-command", command]));
}

type DispatchField = "referee" | "character" | "referee-prepared" | "character-prepared";

function dispatchContext(command: CommandId, field: DispatchField) {
  return new TextEncoder().encode(JSON.stringify(["player-journal-dispatch", command, field]));
}

function waitingContext(binding: string) {
  return new TextEncoder().encode(JSON.stringify(["player-waiting-act", binding]));
}

function eventContext(event: EventId) {
  return new TextEncoder().encode(JSON.stringify(["player-journal-event", event]));
}

/**
 * Use inside the caller's authorized journal transaction. The caller owns
 * world admission and revocation. Never cache an unwrapped key across calls.
 */
export class PostgreSqlPlayerJournalKeys {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly ring: KeyEncryptionKeys,
  ) {}

  /** Seal once before hashing. An exact retry must reuse the stored envelope. */
  async seal(player: Player, event: EventId, bytes: Uint8Array): Promise<Uint8Array> {
    return sealArtifact(await this.writingKey(player), eventContext(event), bytes);
  }

  /** Serialize first attempts before generating a nonce. Never create a replacement key on retry. */
  async prepareCommand(
    player: Player,
    command: CommandId,
    bytes: Uint8Array,
    denied: boolean,
    purpose: "submit" | "answer" = "submit",
  ): Promise<string | undefined> {
    const scope = [player.tenantId, player.worldId, command];
    const eligible = await this.client.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('player-command/' || $1 || '/' || $3, 0))
       FROM clockgrove.worlds WHERE tenant_id=$1 AND world_id=$2 AND encrypted_player_journal
         AND (NOT $4::boolean OR clockgrove.owns_player_journal_key($1,$2,$5))`,
      [...scope, denied, player.principalId],
    );
    if (!eligible.rows.length) return undefined;
    const existing = await this.client.query(
      `SELECT command_bytes, command_sealed AND target_address->>'worldId'=$2
         AND request_hash='sha256:' || encode(sha256($4::bytea),'hex') AS matches
       FROM clockgrove.command_receipts WHERE tenant_id=$1 AND command_id=$3`,
      [...scope, bytes],
    );
    const row = existing.rows[0] as { command_bytes: Uint8Array; matches: boolean } | undefined;
    if (row) {
      if (!row.matches || !row.command_bytes.length)
        throw new CommandIdempotencyInvariantError(command);
      const original = await this.openCommand(player, command, row.command_bytes);
      if (!original || !Buffer.from(original).equals(bytes))
        throw new CommandIdempotencyInvariantError(command);
      return Buffer.from(row.command_bytes).toString("hex");
    }
    // A late answer can authenticate a pending receipt, never start a new command.
    if (purpose === "answer") throw new CommandIdempotencyInvariantError(command);
    const sealed = await sealArtifact(
      await this.writingKey(player),
      commandContext(command),
      bytes,
    );
    return Buffer.from(sealed).toString("hex");
  }

  async openCommand(player: Player, command: CommandId, sealed: Uint8Array) {
    const key = await this.lookup(player);
    return key && openArtifact(key, commandContext(command), sealed);
  }

  async authenticatedCommand(
    player: Player,
    command: CommandId,
    envelope: Uint8Array,
    digest: unknown,
    expected?: Uint8Array,
  ) {
    const [original] = await this.authenticatedCommands(player, [
      { command, envelope, digest, expected },
    ]);
    if (!original) throw new CommandIdempotencyInvariantError(command);
    return original;
  }

  /** Authenticate a bounded projection with a single membership lock and key unwrap. */
  async authenticatedCommands(
    player: Player,
    entries: readonly {
      command: CommandId;
      envelope: Uint8Array;
      digest: unknown;
      expected?: Uint8Array | undefined;
    }[],
  ) {
    const key = await this.lookup(player);
    return Promise.all(
      entries.map(async ({ command, envelope, digest, expected }) => {
        const original =
          key && envelope.length
            ? await openArtifact(key, commandContext(command), envelope)
            : undefined;
        if (
          !original ||
          digest !== "sha256:" + (await sha256Hex(original)) ||
          (expected && !Buffer.from(original).equals(expected))
        ) {
          throw new CommandIdempotencyInvariantError(command);
        }
        return original;
      }),
    );
  }

  /** Waiting requests precede receipts and use a separate domain from command bytes. */
  async sealWaiting(player: Player, binding: string, request: unknown) {
    const bytes = new TextEncoder().encode(JSON.stringify(request));
    const sealed = await sealArtifact(
      await this.writingKey(player),
      waitingContext(binding),
      bytes,
    );
    return { sealed: Buffer.from(sealed).toString("base64") };
  }

  async openWaiting(player: Player, binding: string, sealed: string) {
    const key = await this.lookup(player);
    if (!key) return undefined;
    const bytes = await openArtifact(key, waitingContext(binding), Buffer.from(sealed, "base64"));
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  }

  /** Dispatches belong to an existing command. A late answer cannot mint a replacement key. */
  async sealDispatch(player: Player, command: CommandId, field: DispatchField, value: unknown) {
    const key = await this.lookup(player);
    if (!key) throw new CommandIdempotencyInvariantError(command);
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const sealed = await sealArtifact(key, dispatchContext(command, field), bytes);
    return { sealed: Buffer.from(sealed).toString("base64") };
  }

  async openDispatch(
    player: Player,
    command: CommandId,
    field: DispatchField,
    value: unknown,
  ): Promise<unknown> {
    if (value == null) return value;
    if (typeof value !== "object" || !("sealed" in value) || typeof value.sealed !== "string")
      throw new CommandIdempotencyInvariantError(command);
    const key = await this.lookup(player);
    if (!key) throw new CommandIdempotencyInvariantError(command);
    const bytes = await openArtifact(
      key,
      dispatchContext(command, field),
      Buffer.from(value.sealed, "base64"),
    );
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  async openReferee(player: Player, command: CommandId, decision: Record<string, unknown>) {
    return {
      prepared: await this.openDispatch(player, command, "referee-prepared", decision.prepared),
      answer: await this.openDispatch(player, command, "referee", decision.answer),
    };
  }

  private async writingKey(player: Player) {
    let key = await this.lookup(player);
    if (!key) {
      const kek = this.ring.currentKekId;
      const wrapped = await this.ring.wrap(kek, await generateDataKey(), keyContext(player, kek));
      await this.client.query(
        `INSERT INTO clockgrove.player_journal_keys
           (tenant_id, world_id, principal_id, kek_id, wrapped_key)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [player.tenantId, player.worldId, player.principalId, kek, wrapped],
      );
      // A concurrent first contribution may have won. Use only the durable key.
      key = await this.lookup(player);
      if (!key) throw new Error("Player journal key unavailable");
    }
    return key;
  }

  /** An absent or inaccessible key gives no content. Authentication errors propagate. */
  async open(
    player: Player,
    event: EventId,
    envelope: Uint8Array,
  ): Promise<Uint8Array | undefined> {
    const key = await this.lookup(player);
    return key && openArtifact(key, eventContext(event), envelope);
  }

  /** Migrator only. A concurrent erasure or rotation must never be overwritten. */
  async rewrap(player: Player, fromKekId: string): Promise<boolean> {
    const next = this.ring.currentKekId;
    if (next === fromKekId) return false;
    const row = await this.stored(player);
    if (!row || row.kek_id !== fromKekId) return false;
    const wrapped = await this.ring.rewrap(
      { aad: (id) => keyContext(player, id) },
      fromKekId,
      row.wrapped_key,
      next,
    );
    const { rows } = await this.client.query(
      `UPDATE clockgrove.player_journal_keys SET kek_id=$6, wrapped_key=$7
       WHERE tenant_id=$1 AND world_id=$2 AND principal_id=$3
         AND kek_id=$4 AND wrapped_key=$5 RETURNING 1`,
      [
        player.tenantId,
        player.worldId,
        player.principalId,
        fromKekId,
        row.wrapped_key,
        next,
        wrapped,
      ],
    );
    return rows.length === 1;
  }

  private async lookup(player: Player) {
    const row = await this.stored(player);
    return row && this.ring.unwrap(row.kek_id, row.wrapped_key, keyContext(player, row.kek_id));
  }

  private async stored(player: Player) {
    const { rows } = await this.client.query(
      `SELECT kek_id, wrapped_key FROM clockgrove.player_journal_keys
       WHERE tenant_id=$1 AND world_id=$2 AND principal_id=$3`,
      [player.tenantId, player.worldId, player.principalId],
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    if (
      !row ||
      typeof row !== "object" ||
      !("kek_id" in row) ||
      typeof row.kek_id !== "string" ||
      !("wrapped_key" in row) ||
      !(row.wrapped_key instanceof Uint8Array)
    ) {
      throw new TypeError("Malformed player journal key");
    }
    return { kek_id: row.kek_id, wrapped_key: row.wrapped_key };
  }
}
