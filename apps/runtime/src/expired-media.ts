import { type R2ObjectEraser, withClientTransaction } from "@clockgrove/persistence";
import { playerMediaKey, type playerMediaStore } from "./player-media-store.js";

/** One cron page. A crash between delete and confirmation repeats an idempotent delete. */
export async function sweepPlayerMedia(
  connect: Parameters<typeof playerMediaStore>[0],
  storage: R2ObjectEraser | undefined,
) {
  const query = (sql: string, values: readonly unknown[] = []) =>
    connect((client) => withClientTransaction(client, {}, () => client.query(sql, values)));
  const { rows } = await query("SELECT id FROM clockgrove.claim_player_media_removals()");
  const ids = (rows as { id: string }[]).map((row) => row.id);
  const deleted = await deleteObjects(storage, ids, playerMediaKey);
  for (const job of ids)
    if (!deleted.includes(job))
      console.error(JSON.stringify({ event: "player-media-removal-pending", job }));
  if (deleted.length)
    await query(
      "SELECT clockgrove.confirm_player_media_removal(id) FROM unnest($1::uuid[]) AS ids(id)",
      [deleted],
    );
}

/** One wave of independent deletes. Only confirmed keys leave the retry queue. */
export async function deleteObjects(
  storage: R2ObjectEraser | undefined,
  ids: readonly string[],
  key: (id: string) => string = (id) => id,
) {
  if (!storage) return [];
  const results = await Promise.allSettled(ids.map(async (id) => storage.delete(key(id))));
  return ids.filter((_, index) => results[index]?.status === "fulfilled");
}
