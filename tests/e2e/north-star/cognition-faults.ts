import { openConsolidation, runConsolidation } from "@clockgrove/application";
import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { expect } from "vitest";
import { withConsolidationPorts } from "../../../apps/runtime/src/consolidation.js";
import { CAPABILITY } from "../../../apps/runtime/test/research-node-fixture.js";
import { decodeStored, storedState } from "../../../apps/runtime/test/stored-state.js";
import {
  authoringBranches,
  authoringFixture,
  settleAuthoringRules,
  submitAuthoringBranchCommand,
} from "../../../apps/runtime/test/world-owner/authoring.js";
import { scriptedGuideSummary } from "../../../apps/runtime/test/world-owner/field-guide-writer.js";
import {
  currentNativeTestIdentity,
  type NativeWorldOwner,
} from "../../../apps/runtime/test/world-owner/native-harness.js";
import { NativeDriver } from "../../../apps/runtime/test/world-owner/native-parity.js";
import { northStarObservers, recoveredNorthStarFaults } from "./owner-recovery.js";
import { recordFaultResults } from "./record.js";

export async function withNorthStarObservers<T>(
  owner: NativeWorldOwner,
  run: (
    observed: NativeWorldOwner,
    connected: (on: boolean) => Promise<void>,
    checkpoint: (rainIntensity?: number) => Promise<void>,
  ) => Promise<T>,
) {
  const { clients, close, ready, projections } = northStarObservers(owner);
  let active = false;
  const checkpoint = async (drain = true, rainIntensity?: number) => {
    if (!active) return;
    if (drain) await new NativeDriver(owner, Promise.resolve(), true).settle();
    const document = await owner.sql(
      `SELECT ${storedState()}::text FROM clockgrove.partition_states WHERE timeline_id='${owner.scope.timelineId}'`,
    );
    const { state } = decodeStored(JSON.parse(document));
    await ready(undefined, state);
    expect(projections[1]).toEqual(projections[0]);
    if (rainIntensity !== undefined)
      for (const projection of projections)
        expect(projection!.weather.rainIntensity).toBe(rainIntensity);
  };
  const connected = async (on: boolean) => {
    active = false;
    close();
    if (on) {
      await Promise.all(clients.map((client) => client.connect()));
      active = true;
      await checkpoint();
    }
  };
  const observed: NativeWorldOwner = {
    ...owner,
    get scriptedConsolidation() {
      return owner.scriptedConsolidation === true;
    },
    submit: async (...args) => {
      const result = await owner.submit(...args);
      if (active && result.status === 200) {
        // A rule can commit before either socket reads the act. Sample the revision
        // after those passes so a coalesced scene cannot overtake the checkpoint.
        const rules = await owner.request(
          `/scene/rule-passes?${new URLSearchParams(owner.scope)}`,
          null,
        );
        expect(rules.body).toEqual({ settled: true });
        await checkpoint(false);
      }
      return result;
    },
    request: async (...args) => {
      const result = await owner.request(...args);
      if (result.status === 200) {
        if (args[0] === "/v1/runtime/talk") await checkpoint();
        else if (args[0].startsWith("/scene/perception-passes?")) await checkpoint(false);
      }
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
    return await run(observed, connected, (rainIntensity) => checkpoint(false, rainIntensity));
  } finally {
    await connected(false);
  }
}

export async function cognitionNorthStarFaults(
  owner: NativeWorldOwner,
  witness: (
    id: string,
    operation: () => Promise<void | string[]>,
    external?: boolean,
  ) => Promise<void>,
) {
  const sql = owner.sql;
  const json = async <T>(query: string): Promise<T> => JSON.parse(await sql(query));
  const post = (path: string, fields: object) =>
    owner.request(`/v1/runtime/${path}`, { version: 1, ...owner.scope, ...fields });
  const body = async (path: string, fields: object) => {
    const response = await post(path, fields);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body;
  };
  const session = async () =>
    decodeConversationSession(await body("conversations/create", { actorId: "fixture.keeper" }))
      .sessionId;
  const check = async (query: string, expected: string) => expect(await sql(query)).toBe(expected);
  const snapshot = (table: string, order: string) =>
    sql(`SELECT json_agg(to_jsonb(item) ORDER BY ${order})::text FROM clockgrove.${table} item`);
  const calls = async () => (await fetch(`${process.env.NATIVE_RESEARCH_ORIGIN}/count`)).text();
  const scope = { ...owner.scope, actorId: "fixture.keeper" };
  const live = `timeline_id='${owner.scope.timelineId}'`;
  const completed = [...recoveredNorthStarFaults];
  const injection = currentNativeTestIdentity();
  const prove = async (id: string, operation: () => Promise<void | string[]>, external = false) => {
    await witness(id, operation, external);
    completed.push(id);
    const recorded = await recordFaultResults("scripted", owner.scope, injection, completed);
    expect(recorded.failurePoints.map(({ id }) => id)).toEqual([...completed, "Worker/DO deploy"]);
  };
  await prove(
    "tool uncertainty",
    async () => {
      const sessionId = await session();
      const request = {
        sessionId,
        messageId: "north-star-uncertain",
        text: `fixture:research 1 ${CAPABILITY} {"q":"down"}`,
      };
      const count = Number(await calls());
      await post("talk", request);
      await expect
        .poll(() => body("turns/status", { sessionId, messageId: request.messageId }))
        .toMatchObject({ phase: "completed" });
      const failed = await body("talk", request);
      expect(decodeTalkReceipt(failed).reply.text).toContain(
        "Fixture research uncertain: tool_uncertain",
      );
      expect(await calls()).toBe(String(count + 1));
      const durable = await snapshot("effect_attempts", "effect_id,attempt_id");
      expect(await body("talk", request)).toEqual(failed);
      expect(await snapshot("effect_attempts", "effect_id,attempt_id")).toBe(durable);
      expect(await calls()).toBe(String(count + 1));
      const effects = await json<{ id: string; disposition: string }[]>(
        `SELECT json_agg(jsonb_build_object('id',i.effect_id,'disposition',a.disposition))::text FROM clockgrove.effect_intents i LEFT JOIN clockgrove.effect_attempts a USING(tenant_id,world_id,timeline_id,effect_id) JOIN clockgrove.agent_runs r USING(tenant_id,run_id) WHERE r.session_id='${sessionId}'`,
      );
      expect(effects).toEqual([{ id: expect.any(String), disposition: "uncertain" }]);
      return [`trusted:research:${effects[0]!.id}`];
    },
    true,
  );
  await prove("context/index lag", async () => {
    const sessionId = await session();
    const manifests = () =>
      sql(`SELECT count(*) FROM clockgrove.context_manifests WHERE session_id='${sessionId}'`);
    const source = await json<{ id: string; revision: number; text: string }>(
      `SELECT json_build_object('id',source_id,'revision',revision,'text',content)::text FROM clockgrove.cognitive_search WHERE actor_id='${scope.actorId}' AND source_kind='belief' AND ${live} ORDER BY actor_sequence DESC LIMIT 1`,
    );
    const request = { sessionId, messageId: "north-star-context-baseline", text: source.text };
    await body("talk", request);
    expect(await manifests()).toBe("1");
    await owner.withSqlClient(async (client) => {
      await client.query("BEGIN");
      let talk: ReturnType<typeof post> | undefined;
      try {
        await client.query("LOCK TABLE clockgrove.cognitive_search IN ACCESS EXCLUSIVE MODE");
        const [row] = (await client.query("SELECT pg_backend_pid() AS pid")).rows;
        const pid = (row as { pid: number }).pid;
        expect(Number.isSafeInteger(pid)).toBe(true);
        // Recall ranks candidates from the index before it reads their text, so it waits there first.
        const contextRead = /SELECT clockgrove\.turn_\w+_candidates\(/u;
        talk = post("talk", { ...request, messageId: "north-star-context-lag" });
        await expect
          .poll(async () => {
            const queries = await sql(
              `SELECT coalesce(json_agg(query),'[]')::text FROM pg_stat_activity WHERE datname=current_database() AND ${pid}=ANY(pg_blocking_pids(pid))`,
            );
            return JSON.parse(queries) as string[];
          })
          .toEqual(expect.arrayContaining([expect.stringMatching(contextRead)]));
      } finally {
        await client.query("ROLLBACK");
        if (talk) expect((await talk).status).toBe(200);
      }
    });
    await expect
      .poll(() => body("turns/status", { sessionId, messageId: "north-star-context-lag" }))
      .toMatchObject({ phase: "completed" });
    expect(await manifests()).toBe("2");
    await check(
      `SELECT count(DISTINCT m.run_id) FROM clockgrove.context_manifests m CROSS JOIN LATERAL jsonb_array_elements(m.entries) entry WHERE session_id='${sessionId}' AND entry->>'source'='belief' AND entry->>'scope'='actor' AND entry->>'sourceId'='${source.id}' AND (entry->>'version')::int=${source.revision} AND entry->>'decision'='included'`,
      "2",
    );
  });
  await owner.withSqlClient((client) => settleAuthoringRules(owner, client));
  const authored = await authoringFixture(owner, "north-star-storm");
  const head = authored.cut.manifest.partitionHeads.find((h) => h.spaceId === owner.scope.spaceId);
  expect(head).toBeDefined();
  const ctx = { ...authored, head: head!, scope: { ...authored.scope, spaceId: head!.spaceId } };
  expect(authored.cut.manifest.ruleBaseline?.incomplete).not.toContain(ctx.head.partitionId);
  return async () => {
    for (const summary of [false, true]) {
      await prove(summary ? "summary failure" : "memory/consolidation failure", () =>
        withConsolidationPorts(
          { PROVIDER_ENVIRONMENT: "local" },
          owner.withSqlClient,
          scope,
          undefined,
          async (installed) => {
            const scripted = summary
              ? scriptedGuideSummary(owner, scope.actorId, [{ kind: "http", status: 503 }])
              : undefined;
            const ports = { ...installed, ...(scripted ? { summarize: scripted.summarize } : {}) };
            const simulationTime =
              Number(
                await sql(`SELECT simulation_time FROM clockgrove.partition_states WHERE ${live}`),
              ) + (summary ? 1200002 : 600001);
            const opened = await openConsolidation(ports, { scope, simulationTime });
            if (opened.status !== "opened") throw new Error(opened.status);
            const id = opened.job.consolidationId;
            const run = () => runConsolidation(ports, scope, id);
            if (scripted) {
              const before = await snapshot("cognitive_events", "event_id");
              expect((await run()).state).toBe("failed");
              expect(await ports.store.read(scope, id)).toMatchObject({
                failedStep: "decide",
                reason: "consolidation-model-failed",
              });
              expect(scripted.provider.calls).toHaveLength(1);
              expect(await snapshot("cognitive_events", "event_id")).toBe(before);
              return [];
            } else {
              const manifest = ports.store.manifest.bind(ports.store);
              let fired = 0;
              ports.store.manifest = async (...args) => {
                await manifest(...args);
                fired++;
                throw new Error("north-star manifest interruption");
              };
              await expect(run()).rejects.toThrow("north-star manifest interruption");
              ports.store.manifest = manifest;
              expect(fired).toBe(1);
              const frozen = (await ports.store.read(scope, id))!.manifest!;
              expect(frozen.actorId).toBe("fixture.keeper");
              expect(frozen.items.length).toBeGreaterThan(0);
              expect((await run()).state).toBe("committed");
              expect((await run()).state).toBe("committed");
              await check(
                `SELECT count(*) FROM clockgrove.cognitive_events WHERE event_type='ConsolidationRecorded' AND payload->>'consolidationId'='${id}'`,
                "1",
              );
              const selected = `event_id IN (SELECT jsonb_array_elements_text(committed_event_ids || jsonb_build_array(consolidation_id)) FROM clockgrove.consolidation_jobs WHERE consolidation_id='${id}')`;
              const frozenJson = JSON.stringify(frozen).replaceAll("'", "''");
              const proposalsJson = JSON.stringify(
                (await ports.store.read(scope, id))!.proposals,
              ).replaceAll("'", "''");
              const eventSource = `jsonb_build_object('kind','event','id',e.event_id,'revision',(e.payload->>'revision')::int)`;
              const preceding = `e.payload->>'beliefId'=r.payload->>'beliefId' AND (e.payload->>'revision')::int<(r.payload->>'revision')::int`;
              const expected = `CASE WHEN r.event_type='ConsolidationRecorded' THEN (SELECT jsonb_agg(jsonb_build_object('kind','event','id',item->>'eventId','revision',item->'revision') ORDER BY n) FROM jsonb_array_elements(f->'items') WITH ORDINALITY x(item,n) WHERE CASE WHEN jsonb_path_exists(p,'$[*].cites[*]') THEN item->>'eventId' IN (SELECT jsonb_array_elements_text(proposal->'cites') FROM jsonb_array_elements(p) proposal) ELSE n=1 END) WHEN r.event_type='EpisodeAccessibilityChanged' THEN jsonb_build_array(jsonb_build_object('kind','event','id','${id}','revision',1),(SELECT jsonb_build_object('kind','event','id',item->>'eventId','revision',1) FROM jsonb_array_elements(f#>'{maintenance,sources}') item WHERE item#>>'{payload,episodeId}'=r.payload->>'episodeId' AND NOT item->'payload' ? 'beliefId' AND NOT item->'payload' ? 'accessibility')) WHEN r.event_type='BeliefRevised' AND NOT r.payload ? 'consolidationId' THEN (SELECT jsonb_agg(jsonb_build_object('kind','event','id',item->>'eventId','revision',item->'revision') ORDER BY item->>'kind') FROM jsonb_array_elements(f->'items') item WHERE (item->>'kind'='belief' AND item->>'id'=r.payload->>'beliefId') OR (item->>'kind'='episode' AND item->>'id'=r.payload->>'episodeId')) WHEN r.event_type='BeliefRevised' AND r.payload->>'consolidationId'='${id}' THEN jsonb_build_array(jsonb_build_object('kind','event','id','${id}','revision',1)) || CASE r.payload->>'status' WHEN 'weakened' THEN (SELECT jsonb_build_array(${eventSource}) FROM evidence e WHERE ${preceding} ORDER BY (e.payload->>'revision')::int DESC LIMIT 1) WHEN 'consolidated' THEN (SELECT jsonb_agg(${eventSource} ORDER BY (e.payload->>'revision')::int) FROM evidence e WHERE ${preceding} AND (e.payload->>'revision')::int>coalesce((SELECT max((prior.payload->>'revision')::int) FROM evidence prior WHERE prior.payload->>'beliefId'=r.payload->>'beliefId' AND prior.payload->>'status'='consolidated' AND (prior.payload->>'revision')::int<(r.payload->>'revision')::int),0)) END END`;
              await check(
                `SELECT (WITH manifest AS (SELECT '${frozenJson}'::jsonb f,'${proposalsJson}'::jsonb p), recovered AS (SELECT * FROM clockgrove.cognitive_events WHERE ${selected}), evidence AS (SELECT item->>'eventId' event_id,item->'payload' payload FROM manifest,jsonb_array_elements(coalesce(f#>'{maintenance,sources}','[]'::jsonb)||p) item UNION ALL SELECT event_id,payload FROM recovered WHERE event_type='BeliefRevised' AND payload ? 'consolidationId') SELECT bool_and((r.actor_id='fixture.keeper' AND r.principal_id='system:world:${scope.worldId}' AND r.command_id='trusted:consolidation:${id}' AND r.payload#>>'{provenance,ownerActorId}'='fixture.keeper' AND r.payload#>>'{provenance,acquisition}'='consolidation' AND r.payload#>'{provenance,sources}'=${expected}) IS TRUE) FROM recovered r CROSS JOIN manifest)`,
                "t",
              );
              return [`trusted:consolidation:${id}`];
            }
          },
        ),
      );
    }
    const branch = await owner.withSqlClient((client) =>
      authoringBranches(client).materialize(
        constructTrustedExecutionContext({
          ...ctx.author,
          ...ctx.scope,
          grants: ["runtime:world-author", "runtime:world-command"],
        }),
        ctx.scope,
      ),
    );
    expect(branch).toMatchObject({ partitionId: ctx.head.partitionId, spaceId: ctx.head.spaceId });
    const rain = async (key: string, rainIntensity: number) => {
      const response = await submitAuthoringBranchCommand(
        owner,
        ctx.scope,
        key,
        "world.weather.set",
        { schemaVersion: 2, rainIntensity },
      );
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    };
    await prove("branch isolation", async () => {
      await rain("north-star-branch-rain", 2000);
      await check(
        `SELECT count(*) FROM clockgrove.events WHERE timeline_id='${ctx.scope.timelineId}' AND command_id='north-star-branch-rain'`,
        "1",
      );
    });
    await prove("rule storm", async () => {
      await rain("north-star-storm-rain", 3000);
      await owner.withSqlClient((client) => settleAuthoringRules(owner, client, ctx));
      await check(
        `SELECT string_agg(rule_id||'/'||depth||'/'||disposition||coalesce('/'||reason,''),' ' ORDER BY depth,rule_id) FROM clockgrove.rule_firings WHERE timeline_id='${ctx.scope.timelineId}' AND rule_id LIKE 'beacon.rain-%'`,
        "beacon.rain-rise/1/committed beacon.rain-fall/2/committed beacon.rain-rise/3/committed beacon.rain-fall/4/committed beacon.rain-fall/5/suppressed/depth beacon.rain-rise/5/suppressed/depth",
      );
    });
  };
}
