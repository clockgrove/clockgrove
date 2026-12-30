// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: A private world's character choice, background call and picture are each counted by feature and spend one town budget, and that budget, a restricted mode and a refusing hook each stop all three before a provider is asked.
import type { ShadowDecider } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { ScriptedDecider } from "@clockgrove/model-gateway";
import { expect, it, vi } from "vitest";
import { RUBRIC_PILOT_MODEL } from "../src/actor-model.js";
import { withConsolidationPorts } from "../src/consolidation.js";
import { utilityDriver } from "../src/decision-shadow.js";
import { worldMediaStore } from "../src/world-media-store.js";
import { openTown, packBirth, start, TOWN } from "./kept-world-fixture.js";
import { holdCluster, testWorld, truthOf, withClient } from "./world-fixture.js";

const HOOK = "https://hooks.example.com/admit";

it("holds a private world's own calls to its town's mode, budget and hook", async ({
  onTestFinished,
}) => {
  const cluster = await holdCluster((opened) => openTown(opened, 5));
  onTestFinished(() => cluster.close());
  const sql = truthOf(cluster.fixture);
  const last = async (query: string) => (await sql(query)).trim().split("\n").at(-1)!;
  const connect = <T>(run: Parameters<typeof withClient<T>>[1]) =>
    withClient(cluster.fixture.environment, run);
  const pack = packBirth(await testWorld());
  const [town, world] = await connect(async (client) => [
    await start(client, pack, "town"),
    await start(client, pack, "private"),
  ]);
  if (!town || !world) throw new Error("No world started");
  const space = await last(
    `DELETE FROM clockgrove_birth.kept_worlds WHERE world_id = '${town.worldId}';
     UPDATE clockgrove_birth.kept_worlds SET town_world_id = '${town.worldId}' WHERE world_id = '${world.worldId}';
     SELECT min(space_id) FROM clockgrove.timeline_partitions WHERE world_id = '${town.worldId}'`,
  );
  const townPlace = `'${TOWN}', '${town.worldId}', '${town.timelineId}', '${space}'`;
  const scope = {
    tenantId: decodeOpaqueId(TOWN, "TenantId"),
    worldId: decodeOpaqueId(world.worldId, "WorldId"),
    timelineId: decodeOpaqueId(world.timelineId, "TimelineId"),
    spaceId: decodeOpaqueId(space, "SpaceId"),
  };

  const model = RUBRIC_PILOT_MODEL.aliases[0]!.routes[0]!.model;
  const answer = {
    kind: "answer" as const,
    answer: { type: "choice" as const, label: "hide", confidence: 1 },
    costUsd: 0.00001,
  };
  const provider = new ScriptedDecider({
    [`vercel-ai-gateway/${model}`]: [answer, answer, answer, answer],
  });
  const env = {
    WORLD_MODEL_CONFIG: JSON.stringify(RUBRIC_PILOT_MODEL),
    CONSOLIDATION_MODEL: model,
    USAGE_WEBHOOK_SECRET: "admission-journey-secret-of-ample-length",
  };
  const actorId = decodeOpaqueId("beacon.master", "ObjectId");
  const ask = async (decider: ShadowDecider | undefined, alias: string) => {
    const picked = await decider!.pick({
      alias,
      callId: crypto.randomUUID(),
      state: "A knock.",
      options: { hide: "Hide", stay: "Stay" },
      instructions: "Pick one.",
    });
    return picked.status === "failed" ? picked.code : picked.label;
  };
  const driver = utilityDriver(env, connect, provider)!;
  const paint = vi.fn(async () => ({ frame: new Uint8Array([1]), spentMicrousd: 40 }));
  const store = worldMediaStore(connect, scope, 100_000, undefined, {
    scope,
    usageSecret: env.USAGE_WEBHOOK_SECRET,
  });
  const everyCall = async () => {
    const choose = driver.character!(scope, () => driver.admit(scope));
    const picture = await store(
      {
        holder: "player",
        medium: "picture",
        moment: crypto.randomUUID(),
        limitMicrousd: 100,
        automatic: false,
        allowed: async () => true,
      },
      paint,
    );
    return [
      await ask(
        choose(actorId, "command", RUBRIC_PILOT_MODEL.alias, 1000),
        RUBRIC_PILOT_MODEL.alias,
      ),
      await withConsolidationPorts(env, connect, { ...scope, actorId }, provider, (ports) =>
        ask(ports.decider, ports.policy.modelAlias),
      ),
      picture.status === "withheld" ? picture.cause : picture.status,
    ];
  };
  const refused = (cause: string) => [`usage_refused:${cause}`, `usage_refused:${cause}`, cause];
  const counts = () =>
    last(`SELECT string_agg(feature || ' ' || n || ' ' || cost, ', ' ORDER BY feature) FROM (
      SELECT evidence->>'feature' AS feature, count(*) AS n, sum((evidence->>'costMicrousd')::bigint) AS cost
        FROM clockgrove.feature_model_calls WHERE world_id = '${world.worldId}' GROUP BY 1) made`);
  const held = () => last("SELECT 'held ' || count(*) FROM clockgrove.usage_reservations");

  await sql(`INSERT INTO clockgrove.usage_budgets (tenant_id, world_id, timeline_id, space_id, scope,
      category, quantity, period, max_quantity, principal_id)
    VALUES (${townPlace}, 'world', 'model_call', 'calls', 'day', 3, 'host')`);
  expect(await everyCall()).toEqual(["hide", "hide", "made"]);
  const made = "consolidation 1 10, media-picture 1 40, utility 1 10";
  expect([await counts(), await held()]).toEqual([made, "held 0"]);

  // Those three settled calls are the whole of the town's budget.
  expect(await everyCall()).toEqual(refused("usage_budget_exhausted"));
  await sql(`UPDATE clockgrove.usage_budgets SET max_quantity = 9;
    INSERT INTO clockgrove.world_modes (tenant_id, world_id, timeline_id, space_id, mode, principal_id)
    VALUES (${townPlace}, 'restricted', 'host')`);
  expect(await everyCall()).toEqual(refused("world_mode_restricted"));

  await sql(`UPDATE clockgrove.world_modes SET mode = 'active';
    INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
      membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
    VALUES (${townPlace}, 'host', 'hook-owner', 'hook-owner', ARRAY['owner'], ARRAY['runtime:world-inspect'],
      '{"version":1,"allowedCategories":["operator_evidence"]}', statement_timestamp());
    INSERT INTO clockgrove.usage_admission_hooks (tenant_id, world_id, timeline_id, space_id, principal_id, hook_id, url)
    VALUES (${townPlace}, 'host', 'hook', '${HOOK}')`);
  const hook = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ admit: false, reason: "plan_lapsed" }));
  onTestFinished(() => hook.mockRestore());
  expect(await everyCall()).toEqual(refused("usage_admission_refused:plan_lapsed"));
  expect(
    hook.mock.calls.map(([, sent]) => JSON.parse(String(sent?.body)).admission.source),
  ).toEqual(["media", "character_choice", "background"]);

  expect([provider.calls.length, paint.mock.calls.length]).toEqual([2, 1]);
  expect([await counts(), await held()]).toEqual([made, "held 0"]);
}, 60_000);
