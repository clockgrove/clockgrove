// test-tier: 1
// test-seconds: 12
// test-claim: Undo takes the same wire trips across place counts, commits together, notifies each place and serializes with another player.
// test-reason: Counts actual PostgreSQL messages and checks independent sessions and durable rows.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlWorldCommandJournal, withAtomicWorldCommands } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import { putResource, visitorFixture } from "./visitor-fixture.js";
import { withClient } from "./world-fixture.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { wire } from "./world-owner/round-trips.js";

async function ready(fixture: LocalDatabaseFixture, places: number) {
  const world = await visitorFixture(
    fixture,
    places === 1 ? undefined : "places",
    undefined,
    false,
    async (source) => {
      if (places !== 3) return;
      const path = "policies/behavior.json";
      const read = decodeResource(source.resources[path]!, path) as {
        policy: { places: unknown[] };
      };
      const policy = {
        ...read.policy,
        places: [
          read.policy.places[0],
          { placeId: "beacon.middle", spaces: ["beacon.store"] },
          { placeId: "beacon.top", spaces: ["beacon.tower"] },
        ],
      };
      await putResource(source, "policies", path, { ...read, policy });
    },
  );
  const { sql, target, submit } = world;
  await sql(`INSERT INTO clockgrove_birth.kept_worlds (tenant_id, world_id, person_id, guest)
 VALUES ('${target.tenantId}', '${target.worldId}', 'reader', false)`);
  expect((await submit("join")).outcome).toBe("committed");
  expect((await submit("walk", "north")).outcome).toBe("committed");
  const undo = (journal?: PostgreSqlWorldCommandJournal) =>
    submit(
      "undo",
      { action: { kind: "undo" } },
      null,
      undefined,
      "visitor.commons",
      undefined,
      journal,
    );
  const recorded = () =>
    sql(
      `SELECT count(DISTINCT partition_id) FROM clockgrove.events WHERE event_type='ClockPolicyChanged' AND payload->>'reason'='Undo'`,
    );
  return { ...world, undo, recorded };
}

it("records all places or none with the same number of sequential trips", async () => {
  const counts: number[] = [];
  for (const places of [1, 2, 3]) {
    await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
      const { undo, recorded, sql } = await ready(fixture, places);
      if (places === 3) {
        await sql(`CREATE FUNCTION stop_undo() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN IF NEW.event_type='ClockPolicyChanged' AND NEW.payload->>'reason'='Undo' AND NEW.space_id='beacon.tower'
 THEN RAISE EXCEPTION 'late undo failure' USING ERRCODE='P3616'; END IF; RETURN NEW; END $$;
 CREATE TRIGGER stop_undo BEFORE INSERT ON clockgrove.journal_events FOR EACH ROW EXECUTE FUNCTION stop_undo()`);
        await expect(undo()).rejects.toMatchObject({ code: "P3616" });
        expect(await recorded()).toBe("0");
        expect(
          await sql(
            "SELECT count(DISTINCT command_id) FROM clockgrove.events WHERE command_id='walk'",
          ),
        ).toBe("1");
        await sql("DROP TRIGGER stop_undo ON clockgrove.journal_events");
      }
      await fixture.withLoopbackTransport(async (port) => {
        let trips = 0;
        const proxy = await distantDatabase(port, {
          delayMs: 20,
          sent: wire([], () => {
            trips++;
          }),
        });
        try {
          await withClient(
            {
              ...fixture.environment,
              PGPORT: String(proxy.port),
              PGPASSWORD: fixture.environment.PGPASSWORD ?? ["local", "fixture"].join("-"),
            },
            async (client) => {
              await client.query("SELECT 1");
              trips = 0;
              expect((await undo(new PostgreSqlWorldCommandJournal(client))).outcome).toBe(
                "committed",
              );
              counts.push(trips);
            },
          );
        } finally {
          await proxy.close();
        }
      });
      expect(await recorded()).toBe(String(places));
      expect(await sql("SELECT count(*) FROM clockgrove.events WHERE command_id='walk'")).toBe("0");
    });
  }
  expect(counts[0]).toBeGreaterThan(0);
  expect(counts).toEqual([counts[0], counts[0], counts[0]]);
});

it("keeps another player's act queued behind an undo", async () => {
  await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const { undo, sql, submit, target, recorded } = await ready(fixture, 2);
    await sql(`INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES ('${target.tenantId}','friend');
 INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'friend','friend-member','friend-persona',roles,grants,privacy_ceiling,now()
 FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    const friend = {
      principalId: decodeOpaqueId("friend", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("friend-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("friend-persona", "WorldPersonaId"),
    };
    await withClient(fixture.environment, async (client) => {
      const query = client.query.bind(client);
      let join: ReturnType<typeof submit> | undefined;
      vi.spyOn(client, "query").mockImplementation(async (statement, values) => {
        if (statement.includes("clockgrove.take_back(")) {
          // Pause the real journal after begin_command took the line, until the other session queues.
          join = submit("friend-join", undefined, null, friend);
          await vi.waitFor(async () =>
            expect(
              await sql(
                "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())",
              ),
            ).toBe("1"),
          );
        }
        return query(statement, values);
      });
      expect((await undo(new PostgreSqlWorldCommandJournal(client))).outcome).toBe("committed");
      expect((await join)?.outcome).toBe("committed");
    });
    expect(await recorded()).toBe("2");
    expect(
      await sql(
        "SELECT count(DISTINCT command_id) FROM clockgrove.events WHERE command_id='friend-join' AND principal_id='friend'",
      ),
    ).toBe("1");
  });
});

it("notifies each place only after the undo commits", async () => {
  await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const { authorization, undo, sql } = await ready(fixture, 3);
    const notified: string[] = [];
    await withClient(fixture.environment, async (client) => {
      const run = (rollback: boolean) =>
        withAtomicWorldCommands(client, authorization, async (scoped) => {
          const journal = new PostgreSqlWorldCommandJournal(scoped, {
            async notify(result, _unshown, kind, fresh) {
              notified.push(
                `${kind}:${fresh}:${result.events.find((event) => event.type === "ClockPolicyChanged")?.eventId}`,
              );
              throw new Error("one failed hint must not suppress another");
            },
          });
          expect((await undo(journal)).outcome).toBe("committed");
          expect(notified).toEqual([]);
          if (rollback) throw new Error("abort group");
        });
      await expect(run(true)).rejects.toThrow("abort group");
      expect(notified).toEqual([]);
      await run(false);
    });
    const events = await sql(`SELECT string_agg(event_id, ',' ORDER BY event_id)
      FROM clockgrove.events WHERE event_type='ClockPolicyChanged' AND payload->>'reason'='Undo'`);
    expect(notified).toHaveLength(3);
    expect(notified.sort()).toEqual(
      events
        .split(",")
        .map((id) => `live:true:${id}`)
        .sort(),
    );
  });
});
