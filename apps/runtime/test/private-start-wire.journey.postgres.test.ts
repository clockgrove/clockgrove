// test-tier: 1
// test-seconds: 16
// test-claim: Private starts and an invited join send only the expected statements over two runtime connections, return the opening and look, save one world per key and start its clock even after a refused name. A start answers while the name check records its cost.
// test-reason: The Worker must use real PostgreSQL connections through the MCP entry point.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { adminSql } from "./admin-sql.js";
import { startWorld } from "./guest-shared-world.js";
import { controlClock } from "./wickerfold-world.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

// Pin the full text of the longer queries without copying the place projection here.
const signature = ({ statement }: RoundTrip) => {
  const sql = statement.replaceAll(/\s+/gu, " ").trim();
  return sql.length > 200 ? createHash("sha256").update(sql).digest("hex") : sql;
};
const admit = "a89eb99cb143d1d8763e1e2886792c13242bb50dc1c1544daf9cbcb1370825cd";
const coldCaller = "7b91b0e27c3c3bd486e1de31e1bcc2b5850ae0d3da1e9a27897868434bcbe8b6";
const createWorld = "6b10080df2ce3ccf8386f945171bf52551a9c45dac89d89999a85d03bd0430da";
const guestCaller = "8249bb8b3139372aa7947b3ae1df78eff9109a23a1cf4bcd35ef5815b2bc53fd";
const returnCaller = "e6db6685c0e8589b2a7b54a008f309cff82bdabf347912d354b32c3c1ec9a829";
const enter = "d69123ea40cf6a113458bdc59f1cbd30183ee19b8ce47211a35364bb21c90dad";
const load =
  "WITH loaded AS MATERIALIZED ( SELECT clockgrove.load_first_place($1,$2,$3,$4,$5,$6,$7,$8) AS place ) SELECT place, clockgrove.world_unattended($1,$2) IS NOT NULL AS kept FROM loaded";
const save =
  "SELECT clockgrove.place_pass_facts($1::jsonb, clockgrove.commit_place_batch($1::jsonb, $2::jsonb, $3::jsonb, $4::json, $5::text)) AS written";
const read = "fe28315029293e6afc9eed3fe28e7d5b95250605a265c545fcd54af98caad8f1";

it.for(["single", "several"])(
  "measures private world entry in %s",
  async (layout, { onTestFinished }) => {
    const work = await mkdtemp(join(tmpdir(), "private-start-"));
    onTestFinished(() => rm(work, { recursive: true, force: true }));
    const worker = bundleLocalWorker(work);
    const trips: RoundTrip[] = [];
    const executions: RoundTrip[] = [];
    const logins = new Map<number, string>();
    await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
      const fixture: LocalDatabaseFixture = {
        ...source,
        withLoopbackTransport(operation, options) {
          return source.withLoopbackTransport(async (port) => {
            const proxy = await distantDatabase(port, {
              delayMs: 0,
              sent: wire(trips, undefined, executions, (connection, user) =>
                logins.set(connection, user),
              ),
            });
            try {
              return await operation(proxy.port);
            } finally {
              await proxy.close();
            }
          }, options);
        },
      };
      const opening = "The lamp is out.";
      const { world, call, close } = await startWorld(work, worker, true, undefined, {
        // Keep independent reaction workers off the wire measured for each request.
        database: { fixture, mode: "provision", manualReactions: true },
        time: layout === "single" ? "play" : "own",
        policy: { opening },
        ...(layout === "several" && {
          behavior: {
            places: [
              {
                placeId: "beacon.below",
                spaces: ["beacon.gallery", "beacon.hall", "beacon.store"],
              },
              { placeId: "beacon.above", spaces: ["beacon.tower"] },
            ],
          },
        }),
      });
      try {
        if (layout === "several")
          expect((await controlClock(world, { ...world.scope }, "ResumeWorld")).ok).toBe(true);
        const measure = async (
          tool: string,
          args: Record<string, unknown>,
          label: "first" | "join" | "warm",
        ) => {
          // Same quiet-wire boundary as world-owner/round-trips.ts for earlier reactions.
          for (let seen = -1; seen !== executions.length; await setTimeout(500))
            seen = executions.length;
          const prior = new Set(logins.keys());
          executions.length = trips.length = 0;
          const { value, error } = await call(tool, args);
          const connections = new Set([...logins.keys()].filter((id) => !prior.has(id)));
          for (const { connection } of executions) connections.add(connection);
          const door =
            label === "first"
              ? [admit, coldCaller, createWorld]
              : label === "join"
                ? [guestCaller, enter]
                : [returnCaller, createWorld];
          // The first player’s rule now runs in the same live place. An invited player reuses it.
          const place = label === "join" ? [save, read] : [load, save, read];
          const expected = [...door, ...place];
          const actual = executions.map(signature);
          const prepared = trips.map(signature);
          const roles = [...connections].map((id) => logins.get(id));
          const sessions = executions.map(({ connection }) =>
            connection === executions[0]?.connection ? "door" : "place",
          );
          expect.soft(actual, label).toEqual(expected);
          expect.soft(prepared, label).toEqual(expected);
          expect.soft(roles, label).toEqual(["clockgrove_runtime", "clockgrove_runtime"]);
          expect
            .soft(sessions, label)
            .toEqual([...door.map(() => "door"), ...place.map(() => "place")]);
          expect(error, value.error).toBe(false);
          expect(value).toMatchObject({
            opening,
            look: { place: { id: "beacon.hall" }, you: { name: args.name } },
          });
          return value;
        };
        const home = await measure("play_start", { name: "River" }, "first");
        expect(home.invitation).toEqual(expect.any(String));
        const saved = () =>
          adminSql(
            source.environment,
            "SELECT world_id FROM clockgrove_birth.kept_worlds JOIN clockgrove.journal_events USING (tenant_id,world_id) GROUP BY world_id ORDER BY world_id",
          );
        expect(await saved()).toBe(home.world.worldId);
        if (layout === "several") {
          const clockCommands = (worldId: string) =>
            adminSql(
              source.environment,
              `SELECT count(DISTINCT command_id) FROM clockgrove.journal_events
              WHERE world_id='${worldId}' AND command_id IN ('world-start:${worldId}:SetClockPolicy', 'world-start:${worldId}:ResumeWorld')`,
            );
          expect(await clockCommands(home.world.worldId)).toBe("2");
          const refused = await call("play_start", { name: "4111 1111 1111 1111" });
          expect(refused.value).toMatchObject({
            error: "sensitive-text",
            token: expect.any(String),
          });
          expect(await clockCommands(refused.value.world.worldId)).toBe("2");
          const retry = await call("play_join", { token: refused.value.token, name: "Rain" });
          expect(retry.value.look.you.name).toBe("Rain");
        }
        if (layout === "single") {
          const friend = await measure(
            "play_join",
            { name: "Fern", invitation: home.invitation },
            "join",
          );
          expect(friend.look.people).toMatchObject([{ name: "River" }]);
          const again = { token: home.token, key: "second", name: "River" };
          const next = await measure("play_start", again, "warm");
          expect(next.world.worldId).not.toBe(home.world.worldId);
          // Retry with the original credential and key only, as after a lost response.
          const replay = await call("play_start", again);
          expect(replay.error, replay.value.error).toBe(false);
          expect(replay.value.world).toEqual(next.world);
          expect(replay.value.invitation).not.toBe(next.invitation);
          await adminSql(
            source.environment,
            "UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=2",
          );
          const refused = await call("play_start", { ...again, key: "third" });
          expect(refused.value).toMatchObject({
            error: "world-limit-reached",
            private: true,
            status: 409,
          });
          expect(refused.value.worlds.map((w: { worldId: string }) => w.worldId).sort()).toEqual(
            [home.world.worldId, next.world.worldId].sort(),
          );
          // Fail the last part of birth after the keeper and world have been inserted.
          await adminSql(
            source.environment,
            `UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=3;
             CREATE FUNCTION reject_invitation() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN RAISE EXCEPTION 'refuse invitation'; END $$;
             CREATE TRIGGER reject_invitation BEFORE INSERT ON clockgrove_birth.world_invitations
             FOR EACH ROW EXECUTE FUNCTION reject_invitation();`,
          );
          const failed = await call("play_start", { ...again, key: "late-failure" });
          expect(failed.error).toBe(true);
          expect(failed.value.error).toBe("world_command_failed");
          expect(
            await adminSql(source.environment, "SELECT count(*) FROM clockgrove_birth.kept_worlds"),
          ).toBe("2");
          expect((await saved()).split("\n")).toEqual(
            [home.world.worldId, next.world.worldId].sort(),
          );
        }
      } finally {
        await close();
      }
    });
  },
);

// Decision: 20 ms each way is the distance measured from a live place to its database.
it("starts private worlds while the name check settles its cost", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "private-start-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
    const fixture: LocalDatabaseFixture = {
      ...source,
      withLoopbackTransport(operation, options) {
        return source.withLoopbackTransport(async (port) => {
          const proxy = await distantDatabase(port, { delayMs: 20 });
          try {
            return await operation(proxy.port);
          } finally {
            await proxy.close();
          }
        }, options);
      },
    };
    const { call, close } = await startWorld(work, bundleLocalWorker(work), true, undefined, {
      database: { fixture, mode: "provision" },
      testJudge: true,
      outbound: async (request) => {
        const { questions } = (await request.json()) as {
          questions: Record<string, { type: string; criteria?: object }>;
        };
        return Response.json({
          answers: Object.fromEntries(
            Object.entries(questions).map(([name, { type, criteria }]) => [
              name,
              type === "boolean"
                ? { type, probability: 0 }
                : { type, choice: Object.keys(criteria ?? {})[0] },
            ]),
          ),
        });
      },
    });
    try {
      const { value, error } = await call("play_start", { name: "River" });
      expect(error, value.error).toBe(false);
      expect(value.look.you.name).toBe("River");
    } finally {
      await close();
    }
  });
});
