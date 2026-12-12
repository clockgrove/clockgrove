import { readFile } from "node:fs/promises";
import { type ForkResult, openConsolidation, runConsolidation } from "@clockgrove/application";
import {
  decodeBrowserScope,
  decodeConversationSession,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import {
  createModelGateway,
  InMemoryModelBudget,
  productionAliases,
  ScriptedModelProvider,
} from "@clockgrove/model-gateway";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect } from "vitest";
import { applyBranchChangeset } from "../../../apps/runtime/src/branch-changesets.js";
import {
  consolidationSummaryRoute,
  withConsolidationPorts,
} from "../../../apps/runtime/src/consolidation.js";
import { CAPABILITY } from "../../../apps/runtime/test/research-node-fixture.js";
import { advanceCommand } from "../../../apps/runtime/test/world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  settleAuthoringRules,
  submitAuthoringBranchCommand,
} from "../../../apps/runtime/test/world-owner/authoring.js";
import {
  currentNativeTestIdentity,
  type NativeWorldOwner,
} from "../../../apps/runtime/test/world-owner/native-harness.js";
import { NativeDriver } from "../../../apps/runtime/test/world-owner/native-parity.js";
import {
  type SceneProjection,
  SceneProjectionClient,
  sceneSocket,
} from "../../../packages/client/src/index.js";
import { REPO_ROOT } from "../../../packages/simulator/cli/repo.js";
import { recordFaultResults } from "./record.js";

export async function withNorthStarObservers<T>(
  owner: NativeWorldOwner,
  run: (observed: NativeWorldOwner, connected: (on: boolean) => Promise<void>) => Promise<T>,
) {
  const scope = decodeBrowserScope(owner.scope);
  const projections: (SceneProjection | undefined)[] = [];
  const statuses: string[] = [];
  let active = false;
  const clients = [0, 1].map(
    (index) =>
      new SceneProjectionClient(
        scope,
        async (signal) => sceneSocket(scope, () => owner.token(), await owner.origin(), { signal }),
        (status, _scene, projection) => {
          statuses[index] = status;
          if (status === "ready") projections[index] = projection;
        },
      ),
  );
  const checkpoint = async () => {
    if (!active) return;
    await new NativeDriver(owner, Promise.resolve(), true).settle();
    const revision = BigInt(
      await owner.sql(
        `SELECT revision FROM clockgrove.partition_states WHERE timeline_id='${owner.scope.timelineId}'`,
      ),
    );
    await expect
      .poll(
        () =>
          statuses.every((status) => status === "ready") &&
          projections.every((projection) => projection?.revision === revision),
      )
      .toBe(true);
    expect(projections[1]).toEqual(projections[0]);
  };
  const connected = async (on: boolean) => {
    active = false;
    for (const client of clients) client.disconnect();
    if (on) {
      await Promise.all(clients.map((client) => client.connect()));
      active = true;
      await checkpoint();
    }
  };
  const observed: NativeWorldOwner = {
    ...owner,
    submit: async (...args) => {
      const result = await owner.submit(...args);
      if (result.status === 200) await checkpoint();
      return result;
    },
    request: async (...args) => {
      const result = await owner.request(...args);
      if (args[0] === "/v1/runtime/talk" && result.status === 200) await checkpoint();
      return result;
    },
    replace: async (...args) => {
      const reconnect = active;
      await connected(false);
      await owner.replace(...args);
      if (reconnect) await connected(true);
    },
  };
  try {
    await connected(true);
    return await run(observed, connected);
  } finally {
    await connected(false);
  }
}

export async function cognitionNorthStarFaults(
  owner: NativeWorldOwner,
  cut: ForkResult,
  witness: (id: string, operation: () => Promise<void>, external?: boolean) => Promise<void>,
) {
  const post = (path: string, fields: object) =>
    owner.request(`/v1/runtime/${path}`, { version: 1, ...owner.scope, ...fields });
  const calls = async () => (await fetch(`${process.env.NATIVE_RESEARCH_ORIGIN}/count`)).text();
  const scope = { ...owner.scope, actorId: "fixture.keeper" };
  const live = `timeline_id='${owner.scope.timelineId}'`;
  const completed = [
    "owner restart",
    "model stream failure",
    "socket hibernation",
    "Workflow retry/deploy",
  ];
  const prove = async (id: string, operation: () => Promise<void>, external = false) => {
    await witness(id, operation, external);
    completed.push(id);
  };
  await prove(
    "tool uncertainty",
    async () => {
      const grants = await owner.sql(
        `SELECT grants::text FROM clockgrove.world_memberships WHERE principal_id='principal-runtime' AND ${live}`,
      );
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET grants=array_append(grants,'${CAPABILITY}') WHERE principal_id='principal-runtime' AND ${live}`,
      );
      try {
        const session = decodeConversationSession(
          (await post("conversations/create", { actorId: scope.actorId })).body,
        ).sessionId;
        const request = {
          sessionId: session,
          messageId: "north-star-uncertain",
          text: `fixture:research 1 ${CAPABILITY} {"q":"down"}`,
        };
        const count = Number(await calls());
        await post("talk", request);
        await expect
          .poll(
            async () =>
              (await post("turns/status", { sessionId: session, messageId: request.messageId }))
                .body,
          )
          .toMatchObject({ phase: "completed" });
        const failed = await post("talk", request);
        expect(decodeTalkReceipt(failed.body).reply.text).toContain(
          "Fixture research uncertain: tool_uncertain",
        );
        expect(await calls()).toBe(String(count + 1));
        const effects = () =>
          owner.sql(
            `SELECT json_agg(to_jsonb(a) ORDER BY effect_id,attempt_id)::text FROM clockgrove.effect_attempts a`,
          );
        const durable = await effects();
        expect(await post("talk", request)).toEqual(failed);
        expect(await effects()).toBe(durable);
        expect(await calls()).toBe(String(count + 1));
        expect(
          await owner.sql(
            `SELECT string_agg(a.disposition,',') FROM clockgrove.effect_attempts a JOIN clockgrove.effect_intents i USING(tenant_id,world_id,timeline_id,effect_id) JOIN clockgrove.agent_runs r USING(tenant_id,run_id) WHERE r.session_id='${session}'`,
          ),
        ).toBe("uncertain");
      } finally {
        await owner.withSqlClient((client) =>
          client.query(
            "UPDATE clockgrove.world_memberships SET grants=$1::text[] WHERE principal_id='principal-runtime' AND timeline_id=$2",
            [grants, owner.scope.timelineId],
          ),
        );
      }
    },
    true,
  );
  await prove("context/index lag", async () => {
    const session = decodeConversationSession(
      (await post("conversations/create", { actorId: scope.actorId })).body,
    ).sessionId;
    const text = await owner.sql(
      `SELECT content FROM clockgrove.cognitive_search WHERE actor_id='${scope.actorId}' AND source_kind='belief' AND ${live} ORDER BY actor_sequence DESC LIMIT 1`,
    );
    const candidates = () =>
      owner.withSqlClient(
        async (client) =>
          (
            await client.query(
              "SELECT source_id,revision FROM clockgrove.actor_memory_candidates($1,$2,$3)",
              [owner.scope.tenantId, session, text],
            )
          ).rows,
      );
    const ready = await candidates();
    expect(ready.length).toBeGreaterThan(0);
    await owner.withSqlClient(async (client) => {
      await client.query(
        `CREATE TEMP TABLE north_star_index_lag AS SELECT * FROM clockgrove.cognitive_search WHERE actor_id='${scope.actorId}' AND ${live}`,
      );
      await client.query(
        `DELETE FROM clockgrove.cognitive_search WHERE actor_id='${scope.actorId}' AND ${live}`,
      );
      try {
        expect(await candidates()).toEqual([]);
        const request = { sessionId: session, messageId: "north-star-context-lag", text };
        expect((await post("talk", request)).status).toBe(200);
        expect(
          await owner.sql(
            `SELECT count(*) FROM clockgrove.context_manifests m CROSS JOIN LATERAL jsonb_array_elements(m.entries) entry WHERE session_id='${session}' AND entry->>'source'='retrieval' AND entry->>'scope'='actor' AND entry->>'decision'='included'`,
          ),
        ).toBe("0");
      } finally {
        const columns =
          "tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,source_kind,source_id,revision,epistemic,content,byte_length,source_hash,privacy_class,principal_id,target_space_ids,target_world,chunk_ordinal";
        await client.query(
          `INSERT INTO clockgrove.cognitive_search(${columns}) SELECT ${columns} FROM north_star_index_lag ON CONFLICT DO NOTHING`,
        );
      }
    });
    expect(await candidates()).toEqual(ready);
    expect(
      (await post("talk", { sessionId: session, messageId: "north-star-context-recovered", text }))
        .status,
    ).toBe(200);
    expect(
      await owner.sql(
        `SELECT count(*) FROM clockgrove.context_manifests WHERE session_id='${session}'`,
      ),
    ).toBe("2");
  });
  const time = async () =>
    Number(
      await owner.sql(`SELECT simulation_time FROM clockgrove.partition_states WHERE ${live}`),
    );
  await prove("memory/consolidation failure", async () => {
    await withConsolidationPorts(
      { PROVIDER_ENVIRONMENT: "local" },
      owner.withSqlClient,
      scope,
      undefined,
      async (ports) => {
        const opened = await openConsolidation(ports, {
          scope,
          simulationTime: (await time()) + 600001,
        });
        if (opened.status !== "opened") throw new Error(opened.status);
        const manifest = ports.store.manifest.bind(ports.store);
        let fired = 0;
        ports.store.manifest = async (...args) => {
          await manifest(...args);
          fired++;
          throw new Error("north-star manifest interruption");
        };
        await expect(runConsolidation(ports, scope, opened.job.consolidationId)).rejects.toThrow(
          "north-star manifest interruption",
        );
        ports.store.manifest = manifest;
        expect(fired).toBe(1);
        expect((await runConsolidation(ports, scope, opened.job.consolidationId)).state).toBe(
          "committed",
        );
        expect((await runConsolidation(ports, scope, opened.job.consolidationId)).state).toBe(
          "committed",
        );
        expect(
          await owner.sql(
            `SELECT count(*) FROM clockgrove.cognitive_events WHERE event_type='ConsolidationRecorded' AND payload->>'consolidationId'='${opened.job.consolidationId}'`,
          ),
        ).toBe("1");
      },
    );
  });
  await prove("summary failure", async () => {
    await withConsolidationPorts(
      { PROVIDER_ENVIRONMENT: "local" },
      owner.withSqlClient,
      scope,
      undefined,
      async (ports) => {
        const alias = productionAliases("consolidation.summary", "unused")[0]!;
        const provider = new ScriptedModelProvider({
          [alias.routes[0]!.id]: [{ kind: "http", status: 503 }],
        });
        const gateway = createModelGateway({
          aliases: [{ ...alias, routes: [alias.routes[0]!] }],
          adapters: { "vercel-ai-gateway": provider },
          budget: new InMemoryModelBudget(() => 1000000),
          accounting: { record: () => undefined },
        });
        const configured = {
          ...ports,
          summarize: consolidationSummaryRoute(gateway, {
            ...owner.scope,
            principalId: `system:world:${owner.scope.worldId}`,
            actorId: scope.actorId,
          }),
        };
        const before = await owner.sql(
          "SELECT json_agg(to_jsonb(e) ORDER BY event_id)::text FROM clockgrove.cognitive_events e",
        );
        const opened = await openConsolidation(configured, {
          scope,
          simulationTime: (await time()) + 1200002,
        });
        if (opened.status !== "opened") throw new Error(opened.status);
        expect((await runConsolidation(configured, scope, opened.job.consolidationId)).state).toBe(
          "failed",
        );
        expect(await ports.store.read(scope, opened.job.consolidationId)).toMatchObject({
          failedStep: "decide",
          reason: "consolidation-model-failed",
        });
        expect(provider.calls).toHaveLength(1);
        expect(
          await owner.sql(
            "SELECT json_agg(to_jsonb(e) ORDER BY event_id)::text FROM clockgrove.cognitive_events e",
          ),
        ).toBe(before);
      },
    );
  });
  const ctx = await authoringFixture(owner, "north-star-storm", cut);
  await prove("branch isolation", async () => {
    expect(
      (
        await submitAuthoringBranchCommand(
          owner,
          ctx.scope,
          "north-star-branch-rain",
          "world.weather.set",
          { schemaVersion: 2, rainIntensity: 3000 },
        )
      ).status,
    ).toBe(200);
    expect(
      await owner.sql(
        `SELECT count(*) FROM clockgrove.events WHERE timeline_id='${cut.branchTimelineId}' AND command_id='north-star-branch-rain'`,
      ),
    ).toBe("1");
  });
  await prove("rule storm", async () => {
    const rules = await Promise.all(
      ["rise", "fall"].map(async (name) =>
        decodeResource(
          await readFile(`${REPO_ROOT}/worlds/fixture/resources/rules/rain-${name}.json`),
          `rain-${name}.json`,
        ),
      ),
    );
    const weather = { type: "world.weather.set", version: 2 };
    const applied = await owner.withSqlClient((client) =>
      applyBranchChangeset(
        client,
        authoringBranches(client),
        ctx.author,
        ctx.scope,
        {
          ...ctx.common,
          changesetId: "north-star-storm",
          intentSummary: "Qualify bounded mutually-triggering rain rules",
          requiredGrants: [{ grant: "world.author.rules" }],
          operations: rules.map((rule, index) => ({
            opId: `storm-${index}`,
            action: "create",
            target: "rule",
            id: (rule as { id: string }).id,
            symbol: null,
            rule,
          })),
        },
        {
          ...ctx.catalog,
          commands: [weather],
          commandEffects: [
            {
              ...weather,
              emits: [{ eventType: "weather.changed", eventVersion: 2 }],
              moves: false,
              quantities: [],
            },
          ],
        },
      ),
    );
    expect(applied).toMatchObject({ status: "ready" });
    expect(
      (
        await submitAuthoringBranchCommand(
          owner,
          ctx.scope,
          "north-star-storm-rain",
          weather.type,
          { schemaVersion: 2, rainIntensity: 3000 },
        )
      ).status,
    ).toBe(200);
    await owner.withSqlClient((client) => settleAuthoringRules(owner, client, ctx));
    expect(
      await owner.sql(
        `SELECT string_agg(rule_id||'/'||depth||'/'||disposition||coalesce('/'||reason,''),' ' ORDER BY depth,rule_id) FROM clockgrove.rule_firings WHERE timeline_id='${cut.branchTimelineId}' AND rule_id LIKE 'beacon.rain-%'`,
      ),
    ).toBe(
      "beacon.rain-rise/1/committed beacon.rain-fall/2/committed beacon.rain-rise/3/committed beacon.rain-fall/4/committed beacon.rain-fall/5/suppressed/depth beacon.rain-rise/5/suppressed/depth",
    );
  });
  const recorded = await recordFaultResults(
    "scripted",
    owner.scope,
    currentNativeTestIdentity(),
    completed,
  );
  expect(recorded.failurePoints.map(({ id }) => id)).toEqual([...completed, "Worker/DO deploy"]);
}
