import { withClientTransaction } from "@clockgrove/persistence";
import { askDeskAnswer, deskErase, deskInventory } from "./media-desk.js";
import type { MediaGonePorts } from "./media-gone.js";

interface Removal {
  digest: string;
  sender: string;
  upload: boolean;
  subject: string;
}

/** No transaction spans a desk call. A crash after erase simply repeats an idempotent request. */
export async function eraseExpiredMedia({ desk, sql }: Pick<MediaGonePorts, "desk" | "sql">) {
  if (!desk) return;
  const query = (statement: string, values: string[]) =>
    sql((client) => withClientTransaction(client, {}, () => client.query(statement, values)));
  const page = await deskInventory(desk);
  if (page.length) await query("SELECT clockgrove.queue_orphan_media($1)", [JSON.stringify(page)]);
  const { rows } = await query("SELECT * FROM clockgrove.claim_expired_media()", []);
  // An uncollected ticket and a storage entry can name the same file. Share its
  // confirmation so two erases never race over a single GroveStore journal.
  const confirmations = new Map<string, Promise<boolean>>();
  const erase = async (job: Removal) => {
    const { digest, sender, subject, upload } = job;
    // Even 'waiting' identifies the file after its receipt has expired.
    const item = upload ? (await askDeskAnswer(desk, { digest }, sender, subject))?.item : subject;
    if (!item) return;
    let confirmed = confirmations.get(item);
    if (!confirmed) {
      confirmed = deskErase(desk, { digest }, sender, item);
      confirmations.set(item, confirmed);
    }
    if (await confirmed)
      await query("SELECT clockgrove.confirm_expired_media($1,$2,$3)", [
        digest,
        String(upload),
        subject,
      ]);
  };
  // Four concurrent requests leave room for SQL and other cron work. At most five
  // groups of 10 s lookup + 30 s erase fit within the five-minute claim.
  for (let at = 0; at < rows.length; at += 4)
    await Promise.allSettled((rows.slice(at, at + 4) as Removal[]).map(erase));
}
