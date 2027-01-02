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
  attached(world: GoneMedia, items: readonly string[]): Promise<ReadonlySet<string>>;
  sql<T>(operation: (client: PostgreSqlClient) => Promise<T>): Promise<T>;
  /** Forgets the item's words, characters' memories of it and what quoted it. */
  forget(world: GoneMedia, items: readonly string[]): Promise<void>;
  /** Has the thing's place take it out. */
  withdraw(gone: GoneMedia, place: GoneMediaPlace): Promise<void>;
}

/** Finishes the queued items due, or only `item`, by its id or its thing's; what fails stays queued. */
export async function finishDue(ports: MediaGonePorts, item?: string) {
  const due = await ports.sql((client) => goneMediaDue(client, FINISHED_A_PASS, item));
  const held = Map.groupBy(
    due.filter((gone) => gone.held),
    (gone) => JSON.stringify([gone.tenantId, gone.worldId]),
  );
  const forgotten = new Set<GoneMedia>();
  await Promise.all(
    [...held.values()].map(async (group) => {
      const world = group[0]!;
      try {
        const attached = await ports.attached(
          world,
          group.map((gone) => gone.item),
        );
        const ready = group.filter((gone) => attached.has(gone.item));
        if (ready.length)
          await ports.forget(
            world,
            ready.map((gone) => gone.item),
          );
        for (const gone of ready) forgotten.add(gone);
      } catch {
        // Retry this world's held items under its own principal next pass.
      }
    }),
  );
  const ready = due.filter((gone) => !gone.held || forgotten.has(gone));
  if (!ready.length) return { deleted: 0, left: due.length };
  const places = await ports.sql((client) => goneMediaPlaces(client, ready));
  await Promise.allSettled(places.map((place) => ports.withdraw(ready[place.index]!, place)));
  const deleted = await ports.sql((client) => goneMediaDone(client, ready));
  return { deleted, left: due.length - deleted };
}

/** Resume queued withdrawals even when new uploads are disabled. */
export async function resumeWithdrawals(ports: MediaGonePorts) {
  return finishDue(ports);
}
