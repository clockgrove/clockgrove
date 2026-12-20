import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { visitorFixture } from "./visitor-fixture.js";
import type { DatabaseFixture } from "./world-fixture.js";

it("journals a forbidden referee discovery and lets touch find the humming pebble in darkness", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const requests: unknown[] = [];
    const { submit, identity, sql } = await visitorFixture(fixture, "pebble-day", {
      alias: "referee",
      async dispatch({ request }) {
        requests.push(request);
        const { alias, callId, tenantId, worldId, principalId, personaId, spaceId } = request;
        return {
          ok: true,
          reply: {
            status: "completed",
            value: { proposal: { kind: "found", thing: "hidden-10" } },
            record: {
              alias,
              callId,
              decision: "completed",
              attribution: {
                tenantId,
                worldId,
                principalId,
                personaId,
                actorId: null,
                audience: { kind: "space", id: spaceId },
              },
              attempts: [],
              costMicrousd: 0,
            },
          },
        };
      },
    });
    await submit("join");
    const action = "I feel around for the humming pebble";
    const refusal = { code: "state-condition", reason: "The pebble must hum in the dark." };
    await submit(
      "feel",
      { toolId: "beacon.hammer", targetId: "beacon.desk", action },
      0n,
      identity,
      "visitor.referee",
    );
    expect(requests).toMatchObject([
      {
        action,
        conditions: [
          {
            thing: "hidden-10",
            state: "found",
            actions: ["touch", "referee"],
            dark: true,
            soundId: "hum",
            reason: "The pebble must hum in the dark.",
          },
        ],
        offers: [
          { kind: "mark", grade: 1 },
          { kind: "mark", grade: 2 },
          { kind: "mark", grade: 3 },
        ],
      },
    ]);
    expect(
      JSON.parse(
        await sql(
          "SELECT payload FROM clockgrove.events WHERE command_id='feel' AND event_type='visitor.referee'",
        ),
      ),
    ).toMatchObject({
      outcome: { changed: false, ...refusal },
      effect: { transition: null, revision: "0" },
    });
    expect(
      await submit("lit-touch", { action: { kind: "touch" } }, null, identity, "visitor.sense"),
    ).toMatchObject({
      events: [],
      value: { refusal },
    });
    expect(
      await sql(
        "SELECT count(*) FROM clockgrove.events WHERE event_type='visitor.sense' AND payload->>'kind'='discovered'",
      ),
    ).toBe("0");
  });
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, identity, sql } = await visitorFixture(fixture, "pebble-dark");
    await submit("join");
    expect(
      (await submit("dark-touch", { action: { kind: "touch" } }, null, identity, "visitor.sense"))
        .value,
    ).toMatchObject({
      found: [{ id: "visitor-object-9", name: "Humming pebble" }],
    });
    expect(
      await sql(
        "SELECT command_id FROM clockgrove.events WHERE event_type='visitor.sense' AND payload->>'kind'='discovered'",
      ),
    ).toBe("dark-touch");
  });
});
