import {
  type GoneMedia,
  type GoneMediaPlace,
  goneMediaDone,
  goneMediaDue,
  goneMediaPlaces,
  type PostgreSqlClient,
} from "@clockgrove/persistence";

const FINISHED_A_PASS = 20;

export interface MediaGonePorts {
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
    if (!(await ports.attached(gone))) return false;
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

/** Resume queued withdrawals even when new uploads are disabled. */
export async function resumeWithdrawals(ports: MediaGonePorts) {
  return finishDue(ports);
}
