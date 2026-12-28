// test-tier: 1
// test-seconds: 7.1
// test-claim: A private world nobody visits rests until its player's storyteller is registered for what those who live there do; from then on its time runs with nobody there, and the cron signals what one of them did.
// test-reason: The place's own Durable Object decides whether its alarm rests, and the signal comes from the scheduled Worker.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { expect, it } from "vitest";
import { PERSON, startPrivateWorld } from "./private-world-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

const URL_ = "https://teller.example/news";
/** Past the ten minutes for which an attended world is not asked again whether it may rest. */
const STEP_MS = 11 * 60_000;
const STEPS = 4;
const signals: string[] = [];
const events = new EventsClientExtension({ webhook: { url: URL_ } });
const verified = events.createWebhookHandler();

it("wakes a private world for news its player agreed to", async () => {
  await runNativeWorldOwnerJourney(
    "fixture/reference",
    async (town) => {
      for (const [type, fields] of [
        [
          "SetClockPolicy",
          { simulationMillisecondsPerWallMillisecond: 60, catchUpCapMs: 86_400_000n },
        ],
        ["ResumeWorld", {}],
      ] as const) {
        const command = advanceCommand(town.world, type, 0n, null);
        const payload = { schemaVersion: 1, ...fields };
        const run = await town.submit({ ...command, type, payload });
        expect(run.status, JSON.stringify(run.body)).toBe(200);
      }
      const { scope } = await startPrivateWorld(town);
      const simulated = async () =>
        Number(
          await town.sql(
            `SELECT simulation_time FROM clockgrove.partition_states WHERE world_id = '${scope.worldId}'`,
          ),
        );
      const leave = () =>
        town.sql(
          `SET session_replication_role = replica;
           UPDATE clockgrove_birth.kept_worlds SET played_at = now() - interval '61 minutes';
           UPDATE clockgrove.authority_decisions SET decided_at = now() - interval '61 minutes'
            WHERE world_id = '${scope.worldId}'`,
        );
      /** Lets hours pass with nobody there. */
      const alone = async () => {
        await leave();
        for (let step = 0; step < STEPS; step += 1) await town.clock.advance(STEP_MS);
      };
      const agree = async () => {
        const change = { on: true, kinds: ["resident"], timeZone: "UTC" };
        const news = { scope: { version: 1, ...scope }, change };
        const agreed = await town.request("/v1/runtime/visitors/news", news, PERSON);
        expect(agreed).toMatchObject({ status: 200, body: change });
      };
      // An agreement alone tells nobody, so the world rests.
      await agree();
      await alone();
      const rested = await simulated();
      await alone();
      expect(await simulated()).toBe(rested);

      const client = new Client(
        { name: "teller", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [events] },
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL("https://runtime.example.test/mcp"), {
          authProvider: { token: () => town.token(PERSON) },
          fetch: (input, init) => town.fetchStream(new Request(input, init)),
        }),
      );
      await events.subscribe({ name: "visitor.news", arguments: scope, delivery: "webhook" });
      expect(signals).toEqual(["verification"]);
      await client.close();

      const registered = await simulated();
      await alone();
      // All of it lived through: the first thing a resident does within hearing comes in the last step.
      await expect
        .poll(simulated, { timeout: 30_000 })
        .toBeGreaterThanOrEqual(registered + STEPS * STEP_MS * 60);
      const acted = await town.sql(
        `SELECT string_agg(DISTINCT event_type, ',') FROM clockgrove.events WHERE world_id = '${scope.worldId}'`,
      );
      await town.reconcileDispatches();
      expect(signals, acted).toEqual(["verification", "visitor.news"]);
      await town.reconcileDispatches();
      expect(signals).toHaveLength(2);
    },
    {
      eventWebhook: {
        url: URL_,
        receive: async (request) => {
          const { url, method, headers } = request;
          const body = await request.text();
          const { type, name } = JSON.parse(body) as { type?: string; name?: string };
          signals.push(type ?? name ?? "");
          return type
            ? verified(new Request(url, { method, headers: [...headers], body }))
            : new Response(null, { status: 200 });
        },
      },
    },
  );
}, 60_000);
