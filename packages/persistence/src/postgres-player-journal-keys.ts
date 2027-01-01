import type { KeyEncryptionKeys, RuntimeAuthorizationContext } from "@clockgrove/application";
import type { EventId, WorldId } from "@clockgrove/contracts";
import { generateDataKey, openArtifact, sealArtifact } from "./artifact-crypto.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";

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
    return sealArtifact(key, eventContext(event), bytes);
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
