// test-tier: 1
// test-seconds: 46
// test-claim: Workflow retries and queued calls on a reused connection get separate counts. Unscoped Worker SQL fails at its source. Newly exported methods count overlapping
//   statements and streamed work. First and later resident talks report all PostgreSQL executions and round trips through the actor owner, load the route, recovery list and policies in one statement alongside the guest save, accept the initial key, sealed inputs and lease in one statement, rank lexical memory in one statement beside a warm begin, reuse grants, recall, scene, declarations, history, heard claims and document candidates from begin and publish the referral decision under the original guest reservation, publish the sealed prompt and run with first-step reservation and admission in one statement, and start wake reservation immediately after dispatch using the loaded world day length. A warm owner commits the answer in its third and last trip.
// test-reason: The Worker must use real PostgreSQL connections through the MCP entry point.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { adminSql } from "./admin-sql.js";
import { startWorld } from "./guest-shared-world.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { quietWire, type RoundTrip, wire } from "./world-owner/round-trips.js";

it("counts the resident owner on first and later talks", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "talk-wire-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const worker = bundleLocalWorker(work, join(import.meta.dirname, "database-work.worker.ts"));
  const trips: RoundTrip[] = [];
  const executions: RoundTrip[] = [];
  let roundTrips = 0;
  let measuring = false;
  let saveReplied = false;
  const startedBeforeSaveReply = new Set<number>();
  let beginReplied = false;
  const startedBeforeReply = new Set<number>();
  const logs: string[] = [];
  await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
    const fixture: LocalDatabaseFixture = {
      ...source,
      withLoopbackTransport(operation, options) {
        return source.withLoopbackTransport(async (port) => {
          const proxy = await distantDatabase(port, {
            delayMs: 20,
            distant: () => measuring,
            sent: wire(
              trips,
              () => roundTrips++,
              executions,
              (connection) => {
                if (!saveReplied) startedBeforeSaveReply.add(connection);
                if (!beginReplied) startedBeforeReply.add(connection);
              },
            ),
            beforeReply(send, connection) {
              if (
                executions.some(
                  (trip) =>
                    trip.connection === connection &&
                    trip.statement.includes("clockgrove.commit_place_batch("),
                )
              )
                saveReplied = true;
              if (
                executions.some(
                  (trip) =>
                    trip.connection === connection &&
                    trip.statement.includes("clockgrove.talk_begin("),
                )
              )
                beginReplied = true;
              send();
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
    const { call, close, world } = await startWorld(work, worker, true, undefined, {
      // Keep independent reaction workers off the wire measured for each request.
      database: { fixture, mode: "provision", manualReactions: true, manualPlayHints: true },
      onRuntimeLog: (line) => logs.push(line),
      time: "play",
      modelsOff: true,
    });
    try {
      const lines = () =>
        logs.filter((line) => line.includes('"database_work"')).map((line) => JSON.parse(line));
      const outside = await (await fetch(world.origin + "/untracked")).text();
      expect(outside).toBe("guarded at execute");
      for (const [path, length] of [
        ["/buffered", 7],
        ["/media", 1000],
      ] as const) {
        const response = await fetch(world.origin + path, {
          headers: { "accept-encoding": "identity" },
        });
        expect(
          response.headers.get("content-length"),
          path + " " + response.status + " " + response.headers.get("content-encoding"),
        ).toBe(String(length));
        expect((await response.arrayBuffer()).byteLength).toBe(length);
      }
      expect(await (await fetch(world.origin + "/delayed")).json()).toEqual({ stalled: [] });
      expect(await (await fetch(world.origin + "/late-hint")).json()).toBe("ETIMEDOUT");
      expect(await (await fetch(world.origin + "/hints")).json()).toBe(1);
      const tripsFor = (name: string) =>
        lines()
          .filter((line) => line.name === name)
          .map((line) => line.roundTrips);
      await expect.poll(() => tripsFor("hints")).toEqual([1, 1]);
      expect(tripsFor("delayed")).toEqual([1, 1]);
      expect(await (await fetch(world.origin + "/mailbox")).text()).toBe("done");
      await expect.poll(() => tripsFor("waiting")).toEqual([2]);
      expect(tripsFor("opening")).toEqual([1]);
      expect((await fetch(world.origin + "/workflow")).ok).toBe(true);
      await expect
        .poll(async () => (await fetch(world.origin + "/status")).json())
        .toMatchObject({ status: "complete", output: 2 });
      await expect.poll(() => tripsFor("AuthoringWorkflow.finish")).toEqual([0]);
      expect(tripsFor("AuthoringWorkflow.retry")).toEqual([1, 1]);
      expect(await (await fetch(world.origin + "/parallel")).text()).toBe("done");
      await expect
        .poll(() => lines().filter((line) => line.name === "SpaceDO.parallelStatements"))
        .toEqual([
          {
            event: "database_work",
            name: "SpaceDO.parallelStatements",
            traceId: expect.stringMatching(/^[0-9a-f]{32}$/u),
            roundTrips: 1,
            longestRun: 1,
            statements: 2,
            connections: 1,
            mostRepeated: 2,
          },
        ]);
      expect(await (await fetch(world.origin + "/replay")).text()).toBe("delivered");
      await expect.poll(() => tripsFor("replay")).toEqual([1]);
      expect(await (await fetch(world.origin + "/stream")).json()).toEqual({
        body: "complete",
        roundTrips: 5,
        statements: 6,
        connections: 3,
        longestRun: 4,
      });
      await expect
        .poll(() => lines().filter((line) => line.name === "SpaceDO.streamedStatements"))
        .toEqual([
          {
            event: "database_work",
            name: "SpaceDO.streamedStatements",
            traceId: expect.stringMatching(/^[0-9a-f]{32}$/u),
            roundTrips: 4,
            statements: 4,
            connections: 2,
            longestRun: 3,
            mostRepeated: 4,
          },
        ]);
      const { token } = (await call("play_join")).value;
      for (const key of ["first", "later"]) {
        await quietWire(trips);
        trips.length = executions.length = logs.length = roundTrips = 0;
        startedBeforeReply.clear();
        beginReplied = saveReplied = false;
        startedBeforeSaveReply.clear();
        measuring = true;
        const { error, value } = await call("play_act", {
          token,
          key,
          action: { kind: "talk", personId: "beacon.master", text: "Hello." },
        });
        measuring = false;
        expect(error, JSON.stringify(value)).toBe(false);
        const summaries = () =>
          logs.filter((line) => line.includes('"play_call"')).map((line) => JSON.parse(line));
        await expect.poll(summaries).not.toHaveLength(0);
        await expect
          .poll(() =>
            lines().reduce(
              (sum, line) => ({
                statements: sum.statements + line.statements,
                roundTrips: sum.roundTrips + line.roundTrips,
              }),
              { statements: 0, roundTrips: 0 },
            ),
          )
          .toEqual({ statements: executions.length, roundTrips });
        const counts = lines();
        const player = counts.find((line) => line.name === "play_act");
        const actor = counts.find((line) => line.name === "ActorAgentDO.playTalk");
        expect(actor, JSON.stringify(counts)).toBeDefined();
        expect(actor.traceId).toBe(player.traceId);
        expect(player.longestRunWithOwners).toBeGreaterThan(player.longestRun);
        expect(player.longestRunWithOwners).toBeGreaterThanOrEqual(actor.longestRun);
        expect(JSON.stringify(counts)).not.toMatch(/Hello|beacon|master/u);
        const onTrace = counts.filter((line) => line.traceId === player.traceId);
        for (const key of ["statements", "roundTrips", "connections"])
          expect(onTrace.reduce((sum, line) => sum + line[key], 0)).toBe(summaries()[0][key]);
        const position = (name: string) =>
          executions.findIndex(({ statement }) => statement.includes(`clockgrove.${name}(`));
        expect.soft(position("check_caller")).toBe(0);
        expect(
          executions.filter(({ statement }) => statement.includes("clockgrove.talk_open(")),
        ).toHaveLength(0);
        // The local Worker can evict the actor between calls. A new incarnation
        // loads this participant’s open turns alongside the binding.
        const cold = executions.some(
          ({ statement }) =>
            statement.includes("ORDER BY created_at, session_id") &&
            statement.includes("conversation_turn_fibers f"),
        );
        expect(cold).toBe(key === "first");
        expect(
          executions.filter(({ statement }) => statement.includes("clockgrove.talk_load(")),
        ).toHaveLength(cold ? 1 : 0);
        const insert = position("talk_begin");
        expect(position("commit_place_batch")).toBeGreaterThan(0);
        expect(insert).toBeGreaterThan(position("commit_place_batch"));
        if (cold) expect(position("talk_load")).toBeLessThan(insert);
        expect(
          executions
            .slice(0, insert)
            .some(({ statement }) => statement.includes("AS existing_fiber")),
        ).toBe(false);
        expect(
          executions.filter(({ statement }) => statement.includes("clockgrove.talk_begin(")),
        ).toHaveLength(1);
        expect(
          executions.some(({ statement }) =>
            statement.includes("INSERT INTO clockgrove.conversation_turn_fibers"),
          ),
        ).toBe(false);
        expect(position("principal_turn_sanction")).toBe(-1);
        // A broken read also saves trips. Check that the manifest records a successful
        // lexical search with only the disabled vector route unavailable.
        expect(
          await adminSql(
            source.environment,
            `SELECT count(*) FROM clockgrove.context_manifests WHERE entries @> '[{"source":"retrieval","rule":"vector_unavailable"}]'`,
          ),
        ).toBe(key === "first" ? "1" : "2");
        expect(
          await adminSql(
            source.environment,
            `SELECT count(*) FROM clockgrove.conversation_turn_fibers
               WHERE phase='completed' AND research_model_steps=1
                 AND referral_dispatched AND referral_checked AND referral IS NULL`,
          ),
        ).toBe(key === "first" ? "1" : "2");
        const reserve = position("talk_ready");
        const rankings = executions.filter(({ statement }) =>
          statement.includes("clockgrove.turn_retrieval_candidates("),
        );
        expect(rankings).toHaveLength(1);
        const ranking = rankings[0]!;
        expect(ranking.statement).toContain("clockgrove.turn_exact_candidates(");
        expect(ranking.statement).toContain("clockgrove.actor_memory_access(");
        expect(ranking.statement).toContain("clockgrove.actor_memory_facts(");
        expect(ranking.statement).toContain("clockgrove.actor_memory_grounds(");
        expect(executions.indexOf(ranking)).toBeLessThan(reserve);
        expect(
          executions.some(({ statement }) =>
            statement.includes("SAVEPOINT actor_memory_retrieval"),
          ),
        ).toBe(false);
        if (cold) expect(executions.indexOf(ranking)).toBeGreaterThan(insert);
        else {
          // Startup also crosses the proxy. The independent connection must already be
          // opening before the proxy releases the first byte of the begin response.
          expect(ranking.connection).not.toBe(executions[insert]!.connection);
          expect(startedBeforeReply.has(ranking.connection)).toBe(true);
        }
        expect(position("talk_publish")).toBe(-1);
        expect(
          executions.filter(({ statement }) => statement.includes("clockgrove.talk_ready(")),
        ).toHaveLength(1);
        expect(reserve).toBeGreaterThan(insert);
        const preparationTrips = executions
          .slice(position("commit_place_batch") + 1, reserve + 1)
          .filter(
            ({ statement }) =>
              !statement.includes("clockgrove.talk_load(") && !statement.includes("claim_alarm("),
          );
        expect(
          preparationTrips
            .filter((trip) => trip !== ranking)
            .map((trip) => executions.indexOf(trip)),
        ).toEqual([insert, reserve]);
        if (cold) {
          const load = executions[position("talk_load")]!;
          expect(startedBeforeSaveReply.has(load.connection)).toBe(true);
          expect(load.statement).toContain("clockgrove_birth.pack_artifact_resources");
          expect(load.statement).toContain("clockgrove.streams");
          expect(load.statement).toContain("conversation_turn_fibers f");
        }
        expect(
          executions
            .slice(insert + 1, reserve)
            .filter(({ statement }) =>
              /INSERT INTO clockgrove\.(artifact_references|agent_runs|run_steps|context_manifests)|lease_epoch = lease_epoch \+ 1|SET said_message_id|clockgrove\.prompt_outdated\(/iu.test(
                statement,
              ),
            ),
        ).toEqual([]);
        const preparation = executions.slice(insert + 1, reserve).map(({ statement }) => statement);
        expect(
          preparation.filter((statement) =>
            /actor_capability_policy|memory_recall_state|quietFor|runtime_personality_scene_authorized|media_forgotten_replies|actor_context_candidates|shared_guide_context|SELECT count\(\*\) >= .*FROM clockgrove\.agent_runs|SELECT sequence, message_id, role, content_artifact_id|decoded\.policy -> 'policy' -> 'stances'|data_key\.wrapped_key/iu.test(
              statement,
            ),
          ),
        ).toEqual([]);
        expect(
          executions
            .slice(insert + 1, reserve)
            .some(({ statement }) => statement.includes("aloud.heard")),
        ).toBe(false);
        expect
          .soft(
            executions
              .slice(insert + 1, reserve)
              .filter(
                ({ statement }) =>
                  statement.includes("clockgrove.actor_muted(") &&
                  statement.includes("clockgrove.conversation_turn_fibers") &&
                  statement.includes("clockgrove.conversation_sessions"),
              ),
          )
          .toHaveLength(0);
        expect
          .soft(
            executions
              .slice(insert + 1, reserve)
              .some(({ statement }) => /SELECT\s+referral_checked/iu.test(statement)),
          )
          .toBe(false);
        expect
          .soft(executions.slice(insert + 1, reserve).map(({ statement }) => statement))
          .not.toContainEqual(
            expect.stringMatching(/SELECT\s+prompt_artifact_id[^;]+FROM clockgrove\.agent_runs/iu),
          );
        expect.soft(position("reserve_turn_model_step")).toBe(-1);
        expect.soft(position("admit_usage")).toBeGreaterThan(position("reserve_wake_triage"));
        // The owner starts the shadow only after invoking the responder. The first
        // execution in between must open the shadow's own transaction.
        const wake = position("reserve_wake_triage");
        const commit = position("talk_commit");
        const finish = position("finish_wake_triage");
        expect(commit).toBeGreaterThan(finish);
        expect(
          executions.filter(({ statement }) => statement.includes("clockgrove.talk_commit(")),
        ).toHaveLength(1);
        if (!cold) {
          // Between the last shadow and the place resuming its act, every
          // statement belongs to the owner, including any receipt rereads.
          const resumed = executions.findIndex(
            ({ statement }, i) => i > finish && statement.includes("clockgrove.prepare_world_act("),
          );
          expect(resumed).toBeGreaterThan(commit);
          const saved = executions
            .slice(finish + 1, resumed)
            .filter(
              ({ statement, connection }) =>
                !statement.includes("claim_alarm(") &&
                !(connection === executions[finish]!.connection && statement === "COMMIT"),
            );
          expect(saved).toEqual([executions[commit]]);
          expect([...preparationTrips.filter((t) => t !== ranking), ...saved]).toEqual([
            executions[insert],
            executions[reserve],
            executions[commit],
          ]);
        }
        expect(wake).toBeGreaterThan(reserve);
        const dispatch = executions
          .slice(reserve + 1, wake)
          .filter(({ statement }) => !statement.includes("claim_alarm("));
        expect(dispatch.map(({ statement }) => statement)).toEqual([
          "BEGIN",
          expect.stringMatching(/^SELECT set_config\('app\.tenant_id'/u),
        ]);
        for (const trip of dispatch) expect(trip.connection).toBe(executions[wake]!.connection);
        expect
          .soft(position("finish_wake_triage"))
          .toBeGreaterThan(position("reserve_wake_triage"));
        // The place's own alarm can ring during a talk. Its claim, on a connection of its own, and the
        // statement it overlaps belong to no call.
        const alarm = executions.some(({ statement }) => statement.includes("claim_alarm("));
        const [summary, ...others] = summaries();
        expect(others).toEqual([]);
        expect.soft(summary.tool).toBe("play_act");
        const missed = {
          connections: new Set(trips.map((t) => t.connection)).size - summary.connections,
          statements: executions.length - summary.statements,
          roundTrips: roundTrips - summary.roundTrips,
        };
        if (alarm) {
          expect.soft(missed.connections).toBe(1);
          expect.soft([1, 2]).toContain(missed.statements);
          expect.soft(missed.roundTrips).toBe(missed.statements);
        } else expect.soft(missed).toEqual({ connections: 0, statements: 0, roundTrips: 0 });
      }
    } finally {
      await close();
    }
  });
});
