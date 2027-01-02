// test-tier: 1
// test-seconds: 65
// test-claim: Guest, operator and member MCP looks and acts use one door check, one place read and only the act save,
//   model reservations and settlements, and cold loads they need. Compare every wire execution and startup.
//   Exact phrases and unmatched words add only the model statements and any standalone ask save.
//   Typed acts report speech, arrival, listening and pickup.
//   App looks, chosen acts and words use one request and the same SQL apart from MCP reservation.
// test-reason: The Worker must use real PostgreSQL connections through both HTTP and MCP.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { WorldClient } from "../../../packages/client/src/index.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { member } from "./account-tools.js";
import { gold, startWorld } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it.each(["one", "many", "turns", "dark"])("counts all SQL for typed acts in %s", async (mode) => {
  const work = await mkdtemp(join(tmpdir(), "typed-"));
  try {
    const worker = bundleLocalWorker(work);
    const executions: RoundTrip[] = [];
    const opened = new Set<number>();
    const trips: RoundTrip[] = [];
    let dispatched = false;
    let during: (() => Promise<void>) | undefined;
    const intervening = Promise.withResolvers<void>();
    const write = "clockgrove.commit_place_batch(";
    let resume: (() => void) | undefined;
    const go = "Walk through the north door.";
    const pick = "Bring the hammer along.";
    const listen = "What can I hear?";
    const say = "Good evening everyone!";
    const examine = "What is that desk made of?";
    await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
      const fixture = measuredDatabase(
        source,
        executions,
        opened,
        trips,
        () => {
          if (resume && trips.at(-1)?.statement.includes(write)) {
            resume();
            resume = undefined;
          }
        },
        (send) => {
          if (during && trips.at(-1)?.statement.includes("claim_referee_usage")) {
            const speak = during;
            during = undefined;
            resume = send;
            intervening.resolve(speak().finally(() => resume?.()));
          } else send();
        },
      );
      let { world, call, close } = await startWorld(work, worker, true, undefined, {
        // Keep independent reaction workers off the wire measured for each request.
        database: { fixture, mode: "provision", manualReactions: true, manualPlayHints: true },
        time: "play",
        onRuntimeLog: (line) => {
          if (line.includes("play hints deferred")) dispatched = true;
        },
        refereeScript: {
          [go]: act("move", { exit: "north" }),
          [pick]: act("pickup", { objectId: "beacon.hammer" }),
          [listen]: act("listen"),
          [say]: act("say"),
          [examine]: act("examine", {}, { first: "5" }),
        },
        ...(mode === "many" && {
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
        steadyWeather: true,
        policy: ({ spaces }) => ({
          ...(mode === "dark" && { spaces: spaces.map((room) => ({ ...room, dark: true })) }),
          carrying: true,
          standingSounds: [
            {
              id: "wind",
              spaceId: "beacon.hall",
              radius: 0,
              description: "The shutters rattle",
              stopped: "The shutters stop.",
              returned: "The shutters rattle again.",
            },
          ],
          actLengths: { move: 0, care: 0 },
          playerNeeds: {},
          ...(mode === "turns" && {
            games: [
              {
                id: "table",
                name: "Table",
                about: "Reach the tower.",
                start: { on: "world" },
                players: { min: 1, max: 2 },
                turns: {
                  acts: ["move"],
                  pieces: ["beacon.hammer"],
                  leaveOnExit: false,
                  phases: [{ id: "walk", rule: "ordered", end: { count: 10 } }],
                },
                endings: [
                  {
                    id: "tower",
                    name: "Top",
                    how: "Climb.",
                    says: "Done.",
                    when: { is: "player-in", space: "beacon.tower" },
                    result: "win",
                    others: "neither",
                  },
                ],
              },
            ],
          }),
        }),
      });
      try {
        const joined = (await call("play_join")).value;
        expect(joined.error).toBeUndefined();
        const { token } = joined;
        if (mode === "turns")
          expect((await call("play_games", { token })).value.playing[0].turn).toMatchObject({
            id: "walk",
            rule: "ordered",
          });
        // A writer already serving a batch can also save this act. Count every
        // execution on it, but only new PostgreSQL startups against this call.
        const check = (save?: "save" | "ask", calls = 0, cold = false) => {
          const door = executions[0]?.connection;
          const actual = executions.map(({ statement: sql, connection }) => {
            if (
              connection === door &&
              sql.includes("clockgrove.check_caller(") &&
              sql.includes("reserve_world_mcp_request('body'") &&
              sql.includes("prepare_world_act(")
            )
              return "check";
            if (connection === door) return "extra door query";
            if (sql.includes("clockgrove.read_partition_rows(")) return "load";
            if (sql.includes("pack_artifact_resources") && sql.includes("authoring_declarations"))
              return "pack";
            if (
              sql.includes("clockgrove.look_hearing(") &&
              sql.includes("asked_restart(") &&
              sql.includes("asked_undo(") &&
              sql.includes("turn_choices")
            )
              return "look";
            // The act's save also settles the one model call that chose it.
            if (sql.includes(write))
              return sql.includes("finish_referee_call(") === (calls === 1) ? "save" : "other save";
            if (sql.includes("clockgrove.save_ask(")) return "ask";
            if (sql.includes("clockgrove.claim_referee_usage(")) return "reserve";
            if (sql.includes("clockgrove.finish_referee_call(")) return "settle";
            return sql.trim().slice(0, 65);
          });
          expect.soft(actual, mode).toEqual([
            "check",
            ...(cold ? ["load"] : []),
            // A cold act's load brings the pack.
            ...(cold && !save ? ["pack"] : []),
            ...Array.from({ length: calls }, () => ["reserve", "settle"])
              .flat()
              .slice(0, save === "save" && calls === 1 ? -1 : undefined),
            ...(save ? [save] : []),
            ...(!cold || save ? ["look"] : []),
          ]);
          expect.soft(door !== undefined && opened.has(door)).toBe(true);
          expect.soft([...opened].filter((id) => id !== door)).toHaveLength(1);
        };
        // The save settles the one model call that chose the act.
        const asTyped = (named: string[]) => [
          ...named.map((sql) => (sql.includes(write) ? paidSave : sql)),
          model[0]!,
        ];
        const measure = async (args?: object, outcome: object = { status: "committed" }) => {
          opened.clear();
          executions.length = trips.length = 0;
          const { value } = await call(args ? "play_act" : "play_look", { token, ...args });
          if (args)
            expect(value.outcome, JSON.stringify([args, value.outcome])).toMatchObject(outcome);
          else expect(value.look.place.id).toBe("beacon.hall");
          expect(value).toMatchObject({
            time: expect.anything(),
            may: { act: expect.any(Array), undo: expect.any(Boolean) },
          });
          if (value.outcome?.status !== "refused") expect(value.items).toEqual(expect.any(Array));
          return executions.map(({ statement }) => statement.trim());
        };
        const model = [
          "SELECT * FROM clockgrove.claim_referee_usage($1,$2,$3,$4,$5,$6,$7)",
          "SELECT clockgrove.finish_referee_call($1,$2,$3,$4,$5), mode, reason FROM clockgrove.world_mode($6,$7,$8,$9)",
        ];
        if (mode === "dark") {
          const ada = (await call("play_join", { name: "Ada" })).value;
          const speak = async () => {
            const { value } = await call("play_act", {
              token: ada.token,
              action: { kind: "say", text: "Over here." },
            });
            expect(value.outcome.status).toBe("committed");
          };
          await speak();
          await measure();
          const action = { kind: "say", text: say };
          await measure({ action });
          await speak();
          const named = await measure({ action });
          await speak();
          const typed = () =>
            measure({ words: say }, { status: "committed", ruling: { act: { kind: "say" } } });
          compare("changed before asking", await typed(), asTyped(named));
          // Hold the model's reservation until Ada sends her write. Her post-act
          // look can overlap ours, so inspect the recheck between the writes.
          during = speak;
          await Promise.all([typed(), intervening.promise]);
          expect(resume).toBeUndefined();
          const writes = trips.flatMap(({ statement }, i) =>
            statement.includes(write) ? [i] : [],
          );
          expect(writes).toHaveLength(2);
          const between = trips.slice(writes[0]! + 1, writes[1]).map(({ statement }) => statement);
          expect(
            between.filter((sql) =>
              /SELECT event_id, partition_sequence::text AS sequence|SELECT event_bytes AS bytes FROM clockgrove.events/u.test(
                sql,
              ),
            ),
          ).toEqual([]);
          return;
        }
        // Repeat the immediately preceding tool call on the same warm world. Saying
        // the same words twice leaves the player in the same place for both calls.
        const app = async (
          access: { token: string; credential?: () => Promise<string> },
          place: string,
          input?: { action: { kind: "say"; text: string } } | { words: string },
        ) => {
          const expected = executions.map(({ statement }) =>
            statement
              .replace("clockgrove.reserve_world_mcp_request('exchange',1)", "true")
              .replace(
                "clockgrove.reserve_world_mcp_request('body',$10)",
                "$10::integer IS NOT NULL",
              ),
          );
          const requests: string[] = [];
          const client = new WorldClient(world.origin, {
            fetch: (resource, init) => {
              const request = new Request(resource, init);
              requests.push(request.method + " " + new URL(request.url).pathname);
              return fetch(request);
            },
          });
          opened.clear();
          executions.length = trips.length = 0;
          const value = input ? await client.turn(access, input) : await client.look(access);
          expect(requests).toEqual(["POST /v1/runtime/play"]);
          expect(value).toMatchObject({
            look: { place: { id: place } },
            items: expect.any(Array),
            may: { act: expect.any(Array), undo: expect.any(Boolean) },
            ...(input && {
              outcome: {
                status: "committed",
                ...("words" in input && { ruling: { act: { kind: "say" } } }),
              },
            }),
          });
          compare(
            "app " + JSON.stringify(input),
            executions.map(({ statement }) => statement),
            expected,
          );
        };
        // Load membership and placement before both sides, including after cross-place arrival.
        await measure({ action: { kind: "say", text: "Hello." } });
        await expect.poll(() => dispatched).toBe(true);
        const look = await measure();
        check();
        await app({ token }, "beacon.hall");
        const none = await measure({ words: gold }, { status: "refused", code: "no-effect" });
        check("ask", 1);
        compare(gold, none, [...look, ...model, "SELECT clockgrove.save_ask($1::jsonb)"]);
        const chosen = async (action: object, text?: string) =>
          measure({ action }, { status: "committed", ...(text && { text }) });
        const typed = async (words: string, act: object, text?: string) =>
          measure({ words }, { status: "committed", ruling: { act }, ...(text && { text }) });
        const said = "You said: Good evening everyone!";
        const spoken = await chosen({ kind: "say", text: say }, said);
        check("save");
        await app({ token }, "beacon.hall", { action: { kind: "say", text: say } });
        compare(say, await typed(say, { kind: "say" }, said), asTyped(spoken));
        check("save", 1);
        await app({ token }, "beacon.hall", { words: say });
        const operator = await member(world.origin, world.owner.credential);
        const ora = await operator("play_join", { name: "Ora" });
        expect(ora.token).toBeTypeOf("string");
        const access = { token: ora.token, credential: async () => world.owner.credential };
        // As for the guest, finish first-act placement before comparing warm calls.
        const first = await operator("play_act", {
          token: ora.token,
          action: { kind: "say", text: "Hello." },
        });
        expect(first.outcome.status).toBe("committed");
        for (const input of [
          undefined,
          { action: { kind: "say" as const, text: say } },
          { words: say },
        ]) {
          executions.length = 0;
          const result = await operator(input ? "play_act" : "play_look", {
            token: ora.token,
            ...input,
          });
          if (input) expect(result.outcome.status).toBe("committed");
          await app(access, result.look.place.id, input);
        }
        const desk = { kind: "examine", target: "beacon.desk" };
        const examined = await chosen(desk);
        check("save");
        compare(examine, await typed(examine, desk), [...examined, ...model, ...model]);
        check("save", 2);
        const arrived = "You arrive in Chart gallery.";
        const moved = await chosen({ kind: "go", exit: "north" }, arrived);
        check("save");
        await chosen({ kind: "go", exit: "south" });
        compare(go, await typed(go, { kind: "move", exit: "north" }, arrived), asTyped(moved));
        check("save", 1);
        if (mode === "one") {
          await chosen({ kind: "go", exit: "south" });
          const heard = "You listen. The shutters rattle.";
          await chosen({ kind: "listen" }, heard);
          await typed(listen, { kind: "listen" }, heard);
          await typed(pick, { kind: "pickup", objectId: "beacon.hammer" }, "You pick up Hammer.");
          for (const args of [undefined, { action: { kind: "say", text: say } }]) {
            await close();
            ({ world, call, close } = await startWorld(
              work,
              worker,
              true,
              join(work, "lighthouse"),
              {
                refereeScript: { [say]: act("say") },
                database: { fixture, mode: "resume", manualReactions: true, manualPlayHints: true },
              },
            ));
            await measure(args);
            check(args ? "save" : undefined, 0, true);
          }

          const { personaId } = (await call("play_join", { name: "Ada" })).value;
          const words = "look at Ada";
          expect((await call("play_look", { token })).value.look.care).toContainEqual({
            says: words,
            act: { kind: "observe", personaId },
          });
          const observed = await chosen({ kind: "observe", personaId });
          check("save");
          compare(words, await measure({ words }), observed);
          check("save");
        }
        const account = await member(world.origin, world.player.credential);
        const { pass } = (await call("make_pass", { token })).value;
        const signed = await account("use_pass", { pass });
        expect(signed.token).toBeTypeOf("string");
        for (const args of [
          undefined,
          { action: { kind: "say" as const, text: say } },
          { words: say },
          { words: gold },
        ]) {
          opened.clear();
          executions.length = trips.length = 0;
          const value = await account(args ? "play_act" : "play_look", {
            token: signed.token,
            ...args,
          });
          if (args)
            expect(value.outcome).toMatchObject({
              status: args.words === gold ? "refused" : "committed",
            });
          check(!args ? undefined : args.words === gold ? "ask" : "save", args?.words ? 1 : 0);
          expect(value.look, JSON.stringify(value.error)).toBeDefined();
          if (args?.words !== gold)
            await app(
              { token: signed.token, credential: async () => world.player.credential },
              value.look.place.id,
              args,
            );
        }
        if (mode === "one") {
          const host = (await call("play_start", { time: "play" })).value;
          const { invitation } = (await call("play_invite", { token: host.token, kind: "watch" }))
            .value;
          const watcher = (await call("play_join", { invitation })).value;
          expect(watcher.as).toBe("watch");
          await call("play_look", { token: watcher.token });
          executions.length = 0;
          const { value } = await call("play_look", { token: watcher.token });
          await app({ token: watcher.token }, value.look.place.id);
        }
      } finally {
        await close();
      }
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

// One statement saves a typed act and settles the model call that chose it.
const paidSave = "save and settle";
const named = (sql: string) =>
  sql.includes("commit_place_batch(") && sql.includes("finish_referee_call(") ? paidSave : sql;

// Connections can interleave. Count every occurrence, including transaction control.
function compare(words: string, actual: string[], expected: string[]) {
  const delta = new Map<string, number>();
  for (const sql of actual.map(named)) delta.set(sql, (delta.get(sql) ?? 0) + 1);
  for (const sql of expected.map(named)) delta.set(sql, (delta.get(sql) ?? 0) - 1);
  expect
    .soft(
      [...delta]
        .filter(([, count]) => count !== 0)
        .map(([sql, count]) => [count, sql.replaceAll(/\s+/gu, " ").slice(0, 130)]),
      `${words} sent ${actual.length}, expected ${expected.length}`,
    )
    .toEqual([]);
}

it("counts the judgement of heard words on acceptance and refusal", async ({ onTestFinished }) => {
  const { adminSql } = await import("./admin-sql.js");
  const work = await mkdtemp(join(tmpdir(), "heard-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const worker = bundleLocalWorker(work);
  const executions: RoundTrip[] = [];
  const opened = new Set<number>();
  let refuse = false;
  let judged = 0;
  await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
    const fixture = measuredDatabase(source, executions, opened);
    const { call, close } = await startWorld(work, worker, true, undefined, {
      database: { fixture, mode: "provision", manualReactions: true, manualPlayHints: true },
      steadyWeather: true,
      time: "play",
      testJudge: true,
      outbound: async (request) => {
        judged++;
        const { questions } = (await request.json()) as {
          questions: Record<string, { type: string; criteria?: object }>;
        };
        const answers = Object.entries(questions).map(([name, { type, criteria }]) => [
          name,
          type === "boolean"
            ? { type, probability: name === "password" && refuse ? 1 : 0 }
            : { type, choice: Object.keys(criteria ?? {})[0] },
        ]);
        return Response.json({ answers: Object.fromEntries(answers) });
      },
    });
    try {
      const joined = (await call("play_join")).value;
      expect(joined.error).toBeUndefined();
      const { token } = joined;
      await call("play_join", { name: "Ada" });
      await call("play_look", { token });
      const sql = (query: string) => adminSql(source.environment, query);
      const billed = async () =>
        Number(
          await sql(
            "SELECT count(*) FROM clockgrove.feature_model_calls WHERE evidence->>'feature'='personal-details'",
          ),
        );
      for (const held of [false, true]) {
        const before = await billed();
        refuse = held;
        judged = 0;
        executions.length = 0;
        opened.clear();
        const { value } = await call("play_act", {
          token,
          action: { kind: "say", text: held ? "That is a secret." : "Hello Ada." },
        });
        expect(value.outcome).toMatchObject(
          held
            ? {
                status: "refused",
                code: "personal-details",
                kinds: ["password"],
              }
            : { status: "committed" },
        );
        expect(value.look.place.id).toBe("beacon.hall");
        expect(judged).toBe(1);
        const door = executions[0]!.connection;
        const statements = executions.map(({ connection, statement }) => {
          if (connection === door)
            return statement.includes("clockgrove.check_caller(") ? "check" : "extra door query";
          if (statement.includes("clockgrove.prepare_world_act(")) return "reserve";
          if (statement.includes("clockgrove.commit_place_batch(")) return "save";
          if (
            statement.includes("clockgrove.settle_space_usage(") &&
            statement.includes("INSERT INTO clockgrove.feature_model_calls")
          )
            return "settle";
          if (statement.includes("clockgrove.look_hearing(")) return "look";
          if (statement.includes("INSERT INTO clockgrove.player_history")) return "history";
          return statement.trim().slice(0, 60);
        });
        // A screening refusal keeps a private history entry but no command or speech.
        expect(statements).toEqual(
          held
            ? ["check", "reserve", "settle", "history", "look"]
            : ["check", "reserve", "save", "settle", "look"],
        );
        expect(opened.has(door)).toBe(true);
        expect(opened.size).toBe(2);
        expect(await billed()).toBe(before + 1);
        expect(await sql("SELECT count(*) FROM clockgrove.usage_reservations")).toBe("0");
      }
    } finally {
      await close();
    }
  });
});

function measuredDatabase(
  source: LocalDatabaseFixture,
  executions: RoundTrip[],
  opened: Set<number>,
  trips: RoundTrip[] = [],
  onSync?: () => void,
  beforeReply?: (send: () => void) => void,
): LocalDatabaseFixture {
  return {
    ...source,
    withLoopbackTransport(operation, options) {
      return source.withLoopbackTransport(async (port) => {
        const read = wire(trips, onSync, executions);
        const connections = new Set<number>();
        const proxy = await distantDatabase(port, {
          delayMs: 0,
          ...(beforeReply && { beforeReply }),
          sent(connection, chunk) {
            if (!connections.has(connection)) opened.add(connection);
            connections.add(connection);
            read(connection, chunk);
          },
        });
        try {
          return await operation(proxy.port);
        } finally {
          await proxy.close();
        }
      }, options);
    },
  };
}
