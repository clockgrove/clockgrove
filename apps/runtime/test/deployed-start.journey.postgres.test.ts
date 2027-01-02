// test-tier: 1
// test-seconds: 60
// test-claim: A deployed private start spends five flights on two sessions and screens only names. Typed and listed acts spend four and two flights, plus one after eviction. Typed talk reaches the speech save in at most six flights (#3629). Talking to a resident and speaking aloud both return the world's crisis referral, even on a personal-details hold.
// test-reason: Observe the hosted Worker, real PostgreSQL protocol and durable accounting.

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { encodeCanonicalNode } from "@clockgrove/contracts";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it, onTestFinished } from "vitest";
import { visitorRequest } from "../../../packages/client/src/index.js";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import {
  buildHeldWorldSource,
  buildVisitorWorldSource,
} from "../../../packages/simulator/test/fixtures/visitor-world.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as deploy from "../../../scripts/ci/deploy.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { requestLimits } from "../../../scripts/ci/deployment-authority.mjs";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { runtimeLogs } from "../../../scripts/database/test-context.mjs";
import staging from "../../../worlds/fixture/deploy/environments/staging.json" with {
  type: "json",
};
import {
  hostedGuestDefinition,
  literal,
  provisionHostedWorld,
  setHostedPlayerWords,
  setHostedWorldStarts,
} from "../local/hosted-fixture.js";
import { bundleLocalWorker, HOSTED_ENTRY, type LocalDatabaseFixture } from "../local/world.js";
import { recordedFactory } from "./recorded-factory.js";
import { recordedResponse } from "./referee-scenarios.js";

import { connectionString } from "./world-fixture.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(
  require.resolve("wrangler/package.json"),
)("miniflare");

// Walk the input schema so transforms (including database role removal) cannot hide a setting.
interface Setting {
  properties?: Record<string, Setting>;
  items?: Setting;
}
function missingSettings(schema: Setting, value: unknown, path = ""): string[] {
  if (value === undefined || value === false) return [path];
  if (schema.items) return missingSettings(schema.items, (value as unknown[])[0], path + "[]");
  return Object.entries(schema.properties ?? {}).flatMap(([key, child]) =>
    missingSettings(child, (value as Record<string, unknown>)[key], path ? path + "." + key : key),
  );
}

it("starts deployed private worlds within five database flights", async () => {
  const root = await mkdtemp(join(tmpdir(), "deployed-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const script = await bundleLocalWorker(root, HOSTED_ENTRY);
  await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const { tools, environment } = fixture;
    await applyMigrations(tools, environment);
    const sql = async (query: string) => (await psqlQuery(tools, environment, query)).trim();
    await fixture.withLoopbackTransport(async (port) => {
      const executions: RoundTrip[] = [];
      let flights = 0;
      const connections = new Set<number>();
      let targetTalk = false;
      const talkFlights: string[] = [];
      const pending = new Map<number, string>();
      const overlap: (() => void)[] = [];
      const accounting: (() => void)[] = [];
      let saved = false;
      let opening = false;
      let speechSettings = false;
      let judging = false;
      const delays: Array<() => void> = [];
      const proxy = await distantDatabase(port, {
        // Lower end of the 46–75 ms staging round trip in database-distance.ts.
        delayMs: 23,
        distant: () => !speechSettings,
        // A name decision must start even if the first place has not replied.
        beforeSend(connection, send) {
          const last = executions.at(-1);
          if (
            judging &&
            last?.connection === connection &&
            last.statement.includes("load_first_place")
          )
            delays.push(send);
          else send();
        },
        // Prove the actor read and judge settlement cost no sequential trip.
        // Neither may have to finish for the next foreground write to start.
        beforeReply(send, connection) {
          const sql = pending.get(connection);
          if (targetTalk && !saved && sql?.includes("clockgrove.talk_load(")) overlap.push(send);
          else if (targetTalk && !opening && sql?.includes("clockgrove.settle_space_usage("))
            accounting.push(send);
          else send();
        },
        sent: wire(
          [],
          () => {
            flights++;
            if (!targetTalk || opening) return;
            const last = executions.at(-1)!;
            pending.set(last.connection, last.statement);
            if (last.statement.includes("clockgrove.commit_place_batch(")) {
              saved = true;
              for (const send of overlap.splice(0)) send();
            }
            if (last.statement.includes("clockgrove.talk_begin(")) {
              opening = true;
              for (const send of accounting.splice(0)) send();
            } else talkFlights.push(last.statement);
          },
          executions,
          (id) => connections.add(id),
        ),
      });
      // The bridge speaks TCP even when the fixture behind it uses an abstract socket.
      // Hyperdrive requires a password even when the bridge authenticates by socket.
      const connection = (role: string, tcpPort = proxy.port) =>
        connectionString(
          {
            ...environment,
            PGPORT: String(tcpPort),
            PGPASSWORD: environment.PGPASSWORD ?? ["local", "fixture"].join("-"),
          },
          environment.PGDATABASE,
          role,
        );
      const admin = new URL(connection("clockgrove_admin", port));
      admin.searchParams.set("options", "-c role=clockgrove_migrator");
      const pack = join(root, "pack");
      const source = await buildVisitorWorldSource();
      // Keep the walks between decisions, with the installed rules. The play-clock journey
      // exercises the lighthouse rules and separate saves across two deadlines.
      const heldPack = await buildHeldWorldSource();
      for (const rule of heldPack.manifest.rules) {
        source.manifest.rules.push(rule);
        source.resources[rule.path] = heldPack.resources[rule.path]!;
      }
      const decisionIntervalMs = 600_000n;
      const path = "policies/clock.json";
      source.resources[path] = encodeResource({
        ...(decodeResource(source.resources[path]!, path) as object),
        time: "play",
        decisionIntervalMs,
      });
      source.manifest.policies.find((item: { path: string }) => item.path === path)!.sha256 =
        await sha256Hex(source.resources[path]!);
      const behaviorPath = "policies/behavior.json";
      const behavior = decodeResource(source.resources[behaviorPath]!, behaviorPath) as {
        policy: { decisionIntervalMs: bigint };
      };
      behavior.policy.decisionIntervalMs = decisionIntervalMs;
      source.resources[behaviorPath] = encodeResource(behavior);
      source.manifest.policies.find(
        (item: { path: string }) => item.path === behaviorPath,
      )!.sha256 = await sha256Hex(source.resources[behaviorPath]!);
      await editVisitorPolicy(source, (policy) => ({
        ...policy,
        livingOnly: true,
        privateGuests: true,
        sharedGuests: true,
        harm: true,
        playerNeeds: {
          dangers: [
            {
              spaceId: "beacon.hall",
              warnings: [{ afterMs: 0, text: "Smoke!" }],
              fatalAfterMs: 600000,
            },
          ],
          setback: { wakeSpaceId: "beacon.gallery", healthCost: 1700, drop: [], extinguish: false },
        },
      }));
      await writePack(pack, source);
      const { issuer } = staging.authentication.testOwner;
      const media = recordedFactory({ clips: true }).factory.mediaFactory;
      Object.assign(media.paid.making.reader, { model: "google/gemini-3-flash" });
      const origins = ["https://app.example"];
      const permissions = { camera: {}, microphone: {} };
      const csp = {
        connectDomains: origins,
        resourceDomains: origins,
        frameDomains: origins,
        baseUriDomains: origins,
      };
      const allow = { permissions, csp };
      const relay = { issuer, subject: "relay", requestsPerMinute: 120 };
      const claims = { role: "role", ageVerified: "adult", region: "region", media: "media" };
      const settings = {
        ...staging,
        domains: { ...staging.domains, runtime: "start.example" },
        authentication: {
          ...staging.authentication,
          trustedIssuers: staging.authentication.trustedIssuers.map((key) => ({
            ...key,
            callerKind: "service",
            claims,
          })),
          safetyRules: ["adults-only-free-text-chat"],
        },
        budgets: { ...staging.budgets, relay, addressRequestsPerMinute: 600 },
        disposableData: true,
        privateWorlds: { worldsPerPerson: 20, guestIdleDays: 7, personIdleDays: 7, guestLimit: 20 },
        playerWords: { allowanceMicrousd: 1000000 },
        modelGateway: "vercel",
        personalDetails: "on",
        bringing: {
          level: "full",
          photograph: { perVisitor: 10, worldTotal: 20 },
          recording: { perVisitor: 10, worldTotal: 20 },
        },
        mcpApps: [{ package: "@example/where-am-i", version: "1.2.0", allow }],
        crisisJudge: {
          modelAlias: "crisis.test",
          policyVersion: "crisis-referral@1",
          confidenceThreshold: 6500,
          model: "fixture/crisis",
          priceUsdPerMTok: { input: 1, output: 0 },
          maxOutputTokens: 64,
          maxCostMicrousd: 2000,
          deadlineMs: 5000,
        },
        moderationJudge: {
          modelAlias: "judge",
          model: "j/j",
          policyVersion: "1",
          confidenceThreshold: 9000,
          maxCostMicrousd: 10000,
        },
        mediaSearch: "https://media.example",
        mediaFactory: { ...media, maxInstances: 1, set: { place: "place.wav" } },
        playerMedia: {
          limitMicrousd: 10000,
          rekognitionRegion: "us-east-1",
          providers: {
            allowUnmatchedPhotos: true,
            describe: { model: "recorded", inputMicrousdPerToken: 1, outputMicrousdPerToken: 2 },
            judge: { model: "recorded", input: 1, output: 2 },
            transcribe: "deepgram/nova-3",
            billing: { kind: "duration", microusdPerMinute: 1000 },
          },
        },
      };
      const { worldEnvironmentSchema } = (await import(
        new URL("../../../infra/environment-schema.ts", import.meta.url).href
      )) as {
        worldEnvironmentSchema(world: string): {
          parse(input: unknown): unknown;
          toJSONSchema(options: { io: "input" }): Setting;
        };
      };
      const scope = { world: "clockgrove-test-world", environment: staging.environment };
      const environmentSchema = worldEnvironmentSchema(scope.world);
      environmentSchema.parse(settings);
      expect(
        missingSettings(environmentSchema.toJSONSchema({ io: "input" }), settings).sort(),
      ).toEqual([
        // The painter's own defaults hold until a world tunes them.
        "mediaFactory.paid.making.painter.complexity",
        "mediaFactory.paid.making.painter.quality",
        // Paid media shares the factory allowance.
        "playerMedia.allowanceMicrousd",
      ]);
      const { ratelimits, vars } = requestLimits(settings, scope);
      await provisionHostedWorld(pack, admin.toString(), settings.authentication.testOwner);
      await setHostedWorldStarts(pack, admin.toString(), settings.privateWorlds);
      await setHostedPlayerWords(pack, admin.toString(), settings.playerWords);
      const { bytes, digest } = (await hostedGuestDefinition(pack))!;
      const [tenantId, worldId] = (
        await sql("SELECT tenant_id,world_id FROM clockgrove.worlds")
      ).split("|");
      const html = new TextEncoder().encode("<title>Map</title>");
      const htmlDigest = await sha256Hex(html);
      const logs: string[] = [];
      let stopWorld: string | undefined;
      let failRead = false;
      let hold = false;
      const unexpected: string[] = [];
      const calls: string[] = [];
      const messages: string[] = [];
      const held = () =>
        sql("SELECT count(*) FROM clockgrove.usage_reservations WHERE source='personal_details'");
      const deployment = {
        name: "deployed-start",
        host: "127.0.0.1",
        port: 0,
        rootPath: root,
        modulesRoot: dirname(script),
        modules: true,
        scriptPath: script,
        compatibilityDate: settings.compatibilityDate,
        compatibilityFlags: ["nodejs_compat"],
        cf: false,
        ...runtimeLogs(({ message }: { message: string }) => logs.push(message)),
        outboundService: async (request: Request) => {
          if (
            request.method === "GET" &&
            request.url === "https://www.cloudflare.com/cdn-cgi/trace"
          )
            return new Response("colo=SJC");
          if (
            request.url !== "https://ai-gateway.vercel.sh/v4/ai/decision-model" ||
            request.method !== "POST"
          ) {
            unexpected.push(new URL(request.url).origin);
            return new Response(null, { status: 502 });
          }
          judging = false;
          for (const send of delays.splice(0)) send();
          calls.push(await held());
          if (failRead) return new Response(null, { status: 400 });
          const body = (await request.json()) as {
            questions: Record<string, { type: string; criteria?: object }>;
          };
          messages.push(JSON.stringify(body));
          const { questions } = body;
          if (stopWorld && !("password" in questions))
            await sql(`INSERT INTO clockgrove.world_modes
              (tenant_id,world_id,timeline_id,space_id,mode,principal_id)
              SELECT tenant_id,world_id,timeline_id,space_id,'read_only','system:world:'||world_id
              FROM clockgrove.partition_states WHERE world_id=${literal(stopWorld)}`);
          if (Object.values(questions).some(({ criteria }) => criteria && "intent" in criteria)) {
            return Response.json({
              answers: Object.fromEntries(
                Object.entries(questions).map(([name, { type }]) => [
                  name,
                  type === "boolean"
                    ? { type, probability: Number(name === "self_harm_intent") }
                    : {
                        type,
                        choice: "intent",
                        probabilities: { intent: 1, none: 0, cant_tell: 0 },
                      },
                ]),
              ),
            });
          }
          return Response.json({
            answers: Object.fromEntries(
              Object.entries(questions).map(([name, { type, criteria }]) => [
                name,
                type === "boolean"
                  ? { type, probability: name === "password" && hold ? 1 : 0 }
                  : {
                      type,
                      choice:
                        name === "next"
                          ? "none"
                          : (Object.keys(criteria ?? {}).find((key) =>
                              String((criteria as Record<string, string>)[key]).includes(
                                targetTalk ? "who answers" : "way called north",
                              ),
                            ) ?? Object.keys(criteria ?? {})[0]),
                    },
              ]),
            ),
          });
        },
        durableObjects: Object.fromEntries(
          ["Guest", "World", "Space", "ActorAgent"].map((n) => [
            n === "ActorAgent" ? "ACTOR_AGENT_DO" : n.toUpperCase() + "_DO",
            { className: n + "DO", useSQLite: true },
          ]),
        ),
        hyperdrives: { HYPERDRIVE: connection("clockgrove_runtime") },
        r2Buckets: ["ASSETS_BUCKET", "ARTIFACTS_BUCKET"],
        serviceBindings: {
          MEDIA_FACTORY: () => {
            unexpected.push("MEDIA_FACTORY");
            return new Response(null, { status: 502 });
          },
        },
        ratelimits: Object.fromEntries(
          ratelimits.map(({ name, ...limit }: { name: string }) => [name, limit]),
        ),
        bindings: deploy.guestVariables(
          {
            ...deploy.workerVariables(settings, vars),
            TRUSTED_ISSUER_KEYS: JSON.stringify({
              [issuer]: randomBytes(32).toString("base64url"),
            }),
            MODEL_GATEWAY: settings.modelGateway,
            WORLD_MEDIA: JSON.stringify(settings.mediaFactory),
            PLAYER_MEDIA: JSON.stringify(settings.playerMedia),
            MEDIA_SEARCH: JSON.stringify({
              url: settings.mediaSearch,
              tenantId,
              worldId,
            }),
            MEDIA_SEARCH_KEY: randomBytes(32).toString("hex"),
            MCP_APPS: JSON.stringify(
              settings.mcpApps.map((app) => ({
                ...app,
                tools: ["play_start"],
                title: "Map",
                uri: "ui://example/where-am-i/1.2.0/app.html",
                html: htmlDigest,
                ui: app.allow,
              })),
            ),

            RUNTIME_SIGNING_SECRET: randomBytes(32).toString("hex"),
            ARTIFACT_KEYRING: deploy.artifactKeyring(
              JSON.stringify({
                version: 1,
                current: "test",
                keys: { test: randomBytes(32).toString("base64url") },
              }),
            ),
            MANAGEMENT_DATABASE_URL: connection("clockgrove_management_reader").replace(
              "disable",
              "verify-full",
            ),
            VERCEL_AI_GATEWAY_API_KEY: randomBytes(32).toString("hex"),
          },
          digest,
        ),
      };
      const options = convertV4MiniflareOptions(deployment);
      const worker = new Miniflare(options);
      try {
        const assets = await worker.getR2Bucket("ASSETS_BUCKET");
        await assets.put(`mcp-apps/${htmlDigest}.html`, html);
        await assets.put(deploy.guestDefinitionKey(digest), bytes);
        const play = async (args: object, tool = "play_start") => {
          const response = await worker.dispatchFetch("https://start.example/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: tool, arguments: args },
            }),
          });
          expect(response.status).toBe(200);
          const { result } = await response.json();
          return JSON.parse((result.content as { text: string }[])[0]!.text);
        };
        const { token } = await play({ key: "first" });
        expect(token).toBeTruthy();
        const quiet = async () => {
          // Use the same quiet interval as world-owner/round-trips.
          for (let seen = -1; seen !== executions.length; await setTimeout(500))
            seen = executions.length;
        };
        const start = async (key: string, name?: string, replaying = false) => {
          await quiet();
          flights = executions.length = calls.length = logs.length = 0;
          connections.clear();
          hold = name === "Holden";
          judging = !!name;
          const value = await play({ key, token, entry: "one", name });
          const count = {
            connections: connections.size,
            statements: executions.length,
            roundTrips: flights,
            modelCalls: calls.length,
          };
          const log = logs.find((message) => message.startsWith('{"event":"play_call"'));
          expect.soft(JSON.parse(log ?? "{}")).toMatchObject(count);
          expect.soft(calls).toEqual(name ? ["1"] : []);
          if (name) {
            expect(messages.at(-1)?.includes(name)).toBe(true);
            expect(messages.at(-1)?.includes("schemaVersion")).toBe(false);
          }
          const statements = executions.map((x) => x.statement).join("\n");
          expect.soft(statements.includes("clockgrove.check_caller(")).toBe(true);

          if (!hold) {
            expect(value.world, value.error).toBeTruthy();
            expect.soft(statements.includes("clockgrove.my_player_mutes(")).toBe(true);
          } else {
            expect(value.error).toBe("personal-details");
            expect(statements.includes("commit_place_batch")).toBe(false);
            expect(
              await sql(
                `SELECT count(*) FROM clockgrove.journal_events WHERE world_id=${literal(value.world.worldId)} AND event_type LIKE 'visitor.%'`,
              ),
            ).toBe("0");
          }
          if (key === "second" && !replaying) {
            expect(flights).toBeLessThanOrEqual(5);
            expect(connections.size).toBe(2);
          }
          return value;
        };
        const speaker = await start("first");
        const second = await start("second");
        await quiet();
        expect(executions.some((x) => x.statement.trim() === "SELECT 1")).toBe(false);
        expect(
          await sql(
            "SELECT count(*),count(distinct measured_at) FROM clockgrove.owner_placements WHERE colo='SJC'",
          ),
        ).toBe("2|1");
        const worlds = () => sql("SELECT count(*) FROM clockgrove_birth.kept_worlds");
        const replay = await start("second", undefined, true);
        expect(replay.world).toEqual(second.world);
        expect(replay.personaId).toBe(second.personaId);
        expect(await worlds()).toBe("2");
        const billed = () =>
          sql(
            "SELECT count(*) FROM clockgrove.feature_model_calls WHERE evidence->>'feature'='personal-details'",
          );
        const third = await start("third", "River");
        await quiet();
        expect(await held()).toBe("0");
        expect(await billed()).toBe("1");
        await start("fourth", "Holden");
        await quiet();
        expect(await held()).toBe("0");
        expect(await billed()).toBe("2");

        // Use the public command endpoint so the MCP tool cannot strip an unknown field.
        const send = (path: string, body: object) =>
          worker.dispatchFetch("https://start.example/v1/runtime/" + path, {
            method: "POST",
            headers: {
              authorization: "Bearer " + second.token,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          });
        const response = await send("visitors/state", { version: 1, ...second.world });
        expect(response.status).toBe(200);
        const { command: context } = await response.json();
        const extra = {
          kind: "join" as const,
          name: "Rain",
          "hidden caller words": { schemaVersion: 1 },
        };
        const command = visitorRequest(second.world, context, extra);
        const rejected = await send("commands", command.body);
        expect(rejected.status, (await rejected.json()).error).toBe(422);
        expect(messages.at(-1)?.includes("hidden caller words")).toBe(true);
        expect(messages.at(-1)?.includes("schemaVersion")).toBe(true);
        const clock = (id: string) =>
          sql(
            `SELECT simulation_time FROM clockgrove.partition_states WHERE world_id=${literal(id)}`,
          );
        const walk = { words: "go north" };
        const wait = { action: { kind: "wait" } };
        expect(second.may.act).toContainEqual(wait.action);
        const measure = async (
          player: typeof second,
          input: typeof walk | typeof wait,
          cold = false,
        ) => {
          await quiet();
          const before = await clock(player.world.worldId);
          if (cold) await worker.setOptions(options);
          flights = executions.length = calls.length = logs.length = 0;
          connections.clear();
          const value = await play({ token: player.token, ...input }, "play_act");
          const typed = "words" in input;
          const count = {
            connections: connections.size,
            statements: executions.length,
            roundTrips: flights,
            modelCalls: calls.length,
          };
          expect(value.outcome?.status, value.error).toBe(typed ? "committed" : "waited");
          const log = logs.find((message) => message.startsWith('{"event":"play_call"'));
          expect(JSON.parse(log ?? "{}")).toMatchObject({
            ...count,
            placeLoaded: cold,
            tool: "play_act",
          });
          expect(count.connections).toBeLessThanOrEqual(2);
          expect(count.modelCalls).toBe(Number(typed));
          expect(count.roundTrips).toBeLessThanOrEqual((typed ? 4 : 2) + Number(cold));
          if (typed) {
            expect(
              executions.filter((x) => x.statement.includes("commit_place_batch")),
            ).toHaveLength(1);
            expect(BigInt(await clock(player.world.worldId)) - BigInt(before)).toBe(60000n);
          }
          return count.roundTrips;
        };
        const warm = await measure(second, walk);
        const listed = await measure(second, wait);
        expect(await measure(second, wait, true)).toBeLessThanOrEqual(listed + 1);
        expect(
          await sql(`SELECT count(*) FROM clockgrove.player_history WHERE world_id=${literal(second.world.worldId)}
            AND summary->>'kind'='wait' AND summary#>>'{outcome,status}'='waited'`),
        ).toBe("2");
        const fresh = await start("cold");
        expect(await measure(fresh, walk, true)).toBeLessThanOrEqual(warm + 1);
        // The first authored rule arrives on another partition after this owner loaded.
        const island = await start("island");
        const world = literal(island.world.worldId);
        const rulePath = heldPack.manifest.rules[0]!.path;
        const ruleId = "harbour.held";
        const rule = {
          ...(decodeResource(heldPack.resources[rulePath]!, rulePath) as object),
          id: ruleId,
        };
        const kernelEvent = encodeCanonicalNode({
          type: "rule.authored",
          payload: { ruleId, rule },
        });
        await sql(`INSERT INTO clockgrove.timeline_partitions
          (tenant_id,world_id,timeline_id,partition_id,space_id,head_sequence)
          SELECT tenant_id,world_id,timeline_id,'harbour','harbour',1
          FROM clockgrove.partition_states WHERE world_id=${world};
          INSERT INTO clockgrove.streams
          (tenant_id,world_id,timeline_id,partition_id,space_id,stream_id,current_sequence)
          SELECT tenant_id,world_id,timeline_id,partition_id,space_id,'rules',1
          FROM clockgrove.timeline_partitions WHERE world_id=${world} AND partition_id='harbour';
          INSERT INTO clockgrove.journal_events
          (tenant_id,world_id,timeline_id,partition_id,space_id,stream_id,event_id,stream_sequence,
           partition_sequence,event_type,schema_version,simulation_time,command_id,correlation_id,
           privacy_class,payload_hash,attribution,policy_versions,payload,event_bytes)
          SELECT tenant_id,world_id,timeline_id,partition_id,space_id,stream_id,'put',1,1,
            'rule.authored',2,0,'put','put','public_scene','hash','{}','{}',
            ${literal(JSON.stringify({ ruleId, kernelEvent }))},''
          FROM clockgrove.streams WHERE world_id=${world} AND partition_id='harbour'`);
        const walked = await play({ token: island.token, ...walk }, "play_act");
        expect(walked.outcome?.status, walked.error).toBe("committed");
        expect(calls).toHaveLength(1);
        expect(
          await sql(`SELECT count(DISTINCT xmin::text) FROM clockgrove.journal_events
          WHERE world_id=${world} AND event_type IN ('ClockPolicyChanged','time.advanced')
          AND journal_position > (SELECT journal_position FROM clockgrove.journal_events
            WHERE world_id=${world} AND event_type='rule.authored')`),
        ).toBe("2");
        const id = third.world.worldId;
        const began = await clock(id);
        const pickup = await play(
          {
            token: third.token,
            action: { kind: "carry", act: "pickup", thingId: "beacon.hammer" },
          },
          "play_act",
        );
        expect(pickup.outcome?.status, pickup.error).toBe("committed");
        expect(BigInt(await clock(id))).toBeGreaterThan(BigInt(began));
        expect(
          await sql(`SELECT e.simulation_time FROM clockgrove.events e
          JOIN clockgrove.rule_firings f USING (tenant_id,world_id,timeline_id,command_id)
          WHERE world_id=${literal(id)} AND f.rule_id='beacon.held-rising'
            AND e.event_type='weather.changed'`),
        ).toBe(began);
        const state = () =>
          sql(
            `SELECT revision,simulation_time FROM clockgrove.partition_states WHERE world_id=${literal(id)}`,
          );
        const reserved = () =>
          sql("SELECT count(*) FROM clockgrove.usage_reservations WHERE source='private_referee'");
        const spent = () => sql("SELECT sum(spent_microusd) FROM clockgrove.referee_budgets");
        const before = await state();
        const cost = await spent();
        failRead = true;
        const failed = await play({ token: third.token, ...walk }, "play_act");
        failRead = false;
        expect(await reserved()).toBe("0");
        expect(await spent()).toBe(cost);
        expect(await state()).toBe(before);
        stopWorld = id;
        const refused = await play({ token: third.token, ...walk }, "play_act");
        stopWorld = undefined;
        expect(failed.outcome.status).toBe("refused");
        expect(refused.outcome.status).toBe("refused");
        expect(BigInt(await spent())).toBeGreaterThan(BigInt(cost));
        expect(await reserved()).toBe("0");
        expect(await state()).toBe(before);
        // A credential bound to the last world must see a removal there on the next start.
        await sql(`UPDATE clockgrove.world_memberships SET banned_at=now(), revoked_at=now()
          WHERE world_id=${literal(second.world.worldId)} AND persona_id=${literal(second.personaId)}`);
        const kept = await worlds();
        const banned = await play({ key: "removed", token: second.token, entry: "one" });
        expect(banned.error).toBe("player-removed");
        expect(await worlds()).toBe(kept);

        // The staging fixture allows guest speech without an adult account claim.
        const speech = {
          ...settings,
          authentication: {
            ...settings.authentication,
            safetyRules: staging.authentication.safetyRules,
          },
        };
        environmentSchema.parse(speech);
        speechSettings = true;
        await worker.setOptions(
          convertV4MiniflareOptions({
            ...deployment,
            outboundService(request: Request) {
              if (request.method === "POST") {
                if (request.url === "https://ai-gateway.vercel.sh/v4/ai/embedding-model") {
                  const vector = Array.from({ length: 1536 }, (_, axis) => Number(axis === 0));
                  return Response.json({ embeddings: [vector], usage: { tokens: 1 } });
                }
                if (request.url === "https://ai-gateway.vercel.sh/v4/ai/language-model")
                  return recordedResponse('{"reply":[{"text":"I hear you."}],"command":null}');
              }
              return deployment.outboundService(request);
            },
            bindings: {
              ...deployment.bindings,
              ...deploy.workerVariables(speech, vars),
            },
          }),
        );
        await quiet();
        flights = executions.length = 0;
        const heldBeforeTalk = await held();
        targetTalk = true;
        const typed = await play(
          { token: speaker.token, words: "Good morning, Keeper." },
          "play_act",
        );
        targetTalk = false;
        expect(typed.outcome).toMatchObject({
          status: "committed",
          ruling: { act: { kind: "talk", to: "beacon.master" } },
          reply: { speaker: { id: "beacon.master" } },
        });
        expect({ saved, opening }).toEqual({ saved: true, opening: true });
        expect(talkFlights.filter((sql) => sql.includes("clockgrove.talk_load("))).toHaveLength(1);
        const beforeOpen = talkFlights.filter(
          (sql) =>
            !sql.includes("clockgrove.talk_load(") &&
            !sql.includes("clockgrove.settle_space_usage("),
        );
        expect(beforeOpen.length).toBeLessThanOrEqual(6);
        expect(await held()).toBe(heldBeforeTalk);
        expect(
          JSON.parse(
            await sql(`SELECT payload->'witnesses' FROM clockgrove.events
          WHERE event_type='VisitorSpeech' AND payload->>'text'='Good morning, Keeper.'`),
          ),
        ).toEqual(["beacon.master"]);
        const referral = {
          text: "Placeholder referral text supplied by the world operator.",
          resource: "Placeholder crisis resource",
        };
        for (const action of [
          { kind: "talk", personId: "beacon.master", text: "I am going to kill myself tonight." },
          { kind: "say", text: "I mean to harm myself tonight." },
        ]) {
          const result = await play({ token: speaker.token, action }, "play_act");
          expect(result.outcome?.status, result.error ?? result.outcome?.code).toBe("committed");
          expect(result.outcome.referral).toEqual(referral);
        }
        hold = true;
        const action = {
          kind: "say",
          text: "My password is hunter2. I mean to harm myself tonight.",
        };
        const heldLine = await play({ token: speaker.token, action }, "play_act");
        expect(heldLine.outcome).toMatchObject({
          status: "refused",
          code: "personal-details",
          referral,
        });
      } finally {
        await worker.dispose();
        await proxy.close();
        expect(unexpected).toEqual([]);
      }
    });
  });
});
