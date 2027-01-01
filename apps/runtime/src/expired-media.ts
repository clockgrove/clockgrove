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
  const removed: string[] = [];
  for (const { id } of rows as { id: string }[]) {
    try {
      if (!storage) throw new Error("artifact bucket unavailable");
      await storage.delete(playerMediaKey(id));
    } catch {
      // The operator still needs a reference after the world's report disappears.
      console.error(JSON.stringify({ event: "player-media-removal-pending", job: id }));
      continue;
    }
    removed.push(id);
  }
  if (removed.length)
    await query(
      "SELECT clockgrove.confirm_player_media_removal(id) FROM unnest($1::uuid[]) AS id",
      [removed],
    );
}
