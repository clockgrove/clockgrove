// The media desk no longer keeps an item (issue 1930): its signed message says so, or the world finds
// out by comparing its ids with the desk's. The item is queued, then really deleted as its bringer
// would: the desk confirms every copy gone, the world forgets it, and what it became is taken out.
import {
  type GoneMedia,
  type GoneMediaPlace,
  goneMediaDone,
  goneMediaDue,
  goneMediaPlaces,
  mediaCompared,
  mediaDeskTold,
  mediaToCompare,
  type PostgreSqlClient,
} from "@clockgrove/persistence";
import { type DeskAccess, deskErase, deskMissing, type MediaGoneMessage } from "./media-desk.js";

/** The desk's message arrives here, for the shared world and its private games alike. */
export const MEDIA_GONE_ROUTE = "/v1/runtime/media/gone";

// Decision: a pass of the five-minute cron compares 500 items, so 6,000 kept items are each compared
// about hourly and more take longer in turn; it finishes 20 gone ones, one after another.
const COMPARED_A_PASS = 500;
const FINISHED_A_PASS = 20;

export interface MediaGonePorts {
  readonly desk?: DeskAccess;
  attached(gone: GoneMedia): Promise<boolean>;
  sql<T>(operation: (client: PostgreSqlClient) => Promise<T>): Promise<T>;
  /** Forgets the item's words, characters' memories of it and what quoted it. */
  forget(gone: GoneMedia): Promise<void>;
  /** Has the thing's place take it out. */
  withdraw(gone: GoneMedia, place: GoneMediaPlace): Promise<void>;
}

/** Really deletes one queued item; false while something of it is left, for a later pass. */
async function finish(ports: MediaGonePorts, gone: GoneMedia): Promise<boolean> {
  if (gone.held) {
    // Whatever the desk still has goes first, a page upload's kept answer included.
    if (
      !(await ports.attached(gone)) &&
      (!ports.desk || !(await deskErase(ports.desk, gone, gone.sender, gone.item)))
    )
      return false;
    await ports.forget(gone);
  }
  for (const place of await ports.sql((client) => goneMediaPlaces(client, gone)))
    await ports.withdraw(gone, place).catch(() => undefined);
  return ports.sql((client) => goneMediaDone(client, gone));
}

/** Finishes the queued items due, or only `item`, by its id or its thing's; what fails stays queued. */
export async function finishDue(ports: MediaGonePorts, item?: string) {
  const due = await ports.sql((client) => goneMediaDue(client, FINISHED_A_PASS, item));
  let deleted = 0;
  for (const gone of due) if (await finish(ports, gone).catch(() => false)) deleted += 1;
  return { deleted, left: due.length - deleted };
}

/**
 * Takes the desk's verified message: 404 for an item the world doesn't keep, else 200 once it is
 * queued, whether or not it could be finished at once.
 */
export async function takeGoneMessage(
  ports: MediaGonePorts,
  message: MediaGoneMessage,
): Promise<Response> {
  if (!(await ports.sql((client) => mediaDeskTold(client, message))))
    return Response.json({ error: "media_item_not_found" }, { status: 404 });
  const { left } = await finishDue(ports, message.item);
  return Response.json({ gone: true, finished: left === 0 });
}

/** The scheduled pass: compares the ids due with the desk's, then finishes what is queued. */
export async function catchUpWithDesk(ports: MediaGonePorts) {
  let compared = 0;
  if (!ports.desk) return { compared, ...(await finishDue(ports)) };
  const due = await ports.sql((client) => mediaToCompare(client, COMPARED_A_PASS));
  for (const { items, ...world } of due) {
    const missing = await deskMissing(ports.desk, world, items);
    // No answer says nothing about any item; the other worlds ask the same desk.
    if (missing === undefined) break;
    await ports.sql((client) => mediaCompared(client, world, items, missing));
    compared += items.length;
  }
  return { compared, ...(await finishDue(ports)) };
}
