// test-tier: 2
// test-seconds: 50
// test-claim: A town retries a clock broadcast once per catch-up round, preserving destination order.
// test-reason: The 200-place load exercises more independently lagging owners than the queue has retries.

import { expect, it, vi } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { deliverPlaceMessages } from "../src/place-messages.js";
import { WorldCatchingUpError } from "../src/world-commands.js";
import { placeOwners, placesWorld, room } from "./places-fixture.js";
import { type DatabaseFixture, provisionTestWorld, truthOf, withClient } from "./world-fixture.js";

it("resumes 199 lagging places in one queue retry without overtaking a clock change", async () => {
  const world = await placesWorld({ places: 200, quietTown: true });
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const provisioned = await provisionTestWorld(fixture, world, "principal-places");
    const sql = truthOf(fixture);
    await withClient(fixture.environment, async (client) => {
      const { owner, scopeOf, clock, messages, answer } = placeOwners(client, provisioned, sql);
      const source = scopeOf(room(0));
      const throughMs = (await owner.reader.clockOwner(source))!.nextDueAt! + 1n;
      while (!(await owner.advanceBy(source, { throughMs })).complete) {}
      expect((await clock(0, "run", { type: "ResumeWorld" })).value.status).toBe("committed");
      expect((await clock(0, "stop", { type: "PauseWorld" })).value.status).toBe("committed");
      // The last dispatch includes both clock changes. Split them across a page boundary.
      const changes = await messages("stop");
      expect(changes).toHaveLength(398);
      const read = async (after?: bigint) =>
        after === undefined
          ? { messages: changes.slice(0, 199), after: 1n }
          : { messages: changes.slice(199) };
      let elapsed = 0;
      const destination = placeOwners(client, provisioned, sql, async () => {
        elapsed += 600;
      });
      const timer = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
      try {
        await expect(deliverPlaceMessages(read, destination.answer)).rejects.toBeInstanceOf(
          WorldCatchingUpError,
        );
      } finally {
        timer.mockRestore();
      }
      const recorded = async () =>
        JSON.parse(
          await sql(`
      SELECT json_agg(json_build_array(space_id, event_type,
        CASE WHEN event_type = 'ClockPolicyChanged' THEN causation_id END)
        ORDER BY space_id, partition_sequence)
      FROM clockgrove.events
      WHERE space_id <> '${room(0)}'
        AND event_type IN ('routine.selected', 'time.advanced', 'ClockPolicyChanged')`),
        );
      const destinations = Array.from({ length: 199 }, (_, i) => room(i + 1));
      expect(await recorded()).toEqual(
        destinations.map((place) => [place, "routine.selected", null]),
      );
      await deliverPlaceMessages(read, answer);
      expect(await recorded()).toEqual(
        destinations.flatMap((place) => [
          [place, "routine.selected", null],
          [place, "time.advanced", null],
          [place, "ClockPolicyChanged", changes[0]!.message.eventId],
          [place, "ClockPolicyChanged", changes[199]!.message.eventId],
        ]),
      );
    });
  });
}, 180_000);
