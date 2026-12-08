import { openConsolidation, runConsolidation } from "@clockgrove/application";
import { DEFAULT_BELIEF_POLICY, DEFAULT_CONSOLIDATION_POLICY } from "@clockgrove/kernel";
import {
  createModelGateway,
  InMemoryModelBudget,
  productionAliases,
  ScriptedModelProvider,
} from "@clockgrove/model-gateway";
import { PostgreSqlConsolidationStore } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { consolidationSummaryRoute } from "../src/consolidation.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/field-guide-elder.journey.postgres.test.ts";
const elder = "fixture.companion";
const day = 86_400_000;

it("revises the elder's rain guide when the den is gone and she discovers porch shelter", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference+elder-and-kit");
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const scope = { ...owner.scope, actorId: elder };
    const start = 112 * day;
    expect(
      owner.world.birth.state.lifecycle?.entries.find((row) => row.objectId === elder),
    ).toMatchObject({ bornAt: 0n, stageIndex: 3 });
    const command = async (key: string, type: string, payload: object) => {
      const response = await owner.submit({
        ...advanceCommand(
          owner.world,
          key,
          0n,
          BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states")),
        ),
        type,
        payload,
      });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    };
    const move = (key: string, y: bigint) =>
      command(key, "movement.start", {
        schemaVersion: 1,
        objectId: elder,
        destination: {
          kind: "pose",
          pose: { coordinates: [8000n, y], frameId: "frame-grove", frameVersion: 1 },
        },
        unitsPerSecond: 1000n,
      });
    const advance = async (key: string, offset: number) => {
      const response = await owner.submit(
        advanceCommand(owner.world, key, BigInt(start + offset), null),
      );
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(
        (await owner.request(`/scene/perception-passes?${new URLSearchParams(owner.scope)}`, null))
          .status,
      ).toBe(200);
    };
    const edition = async (number: 1 | 2, shelter: string) => {
      // Both citations must belong to this elder. The belief names the same episode as her direct arrival.
      const sources: { episode: string; belief: string }[] = JSON.parse(
        await owner.sql(`SELECT coalesce(json_agg(json_build_object('episode',ep.event_id,'belief',b.event_id)), '[]')
        FROM clockgrove.cognitive_events ep JOIN clockgrove.cognitive_events b
          ON (ep.tenant_id,ep.world_id,ep.timeline_id,ep.actor_id)=(b.tenant_id,b.world_id,b.timeline_id,b.actor_id)
          AND b.payload->>'episodeId'=ep.payload->>'episodeId'
        WHERE ep.actor_id='${elder}' AND ep.event_type='EpisodeRecorded' AND b.event_type='BeliefRevised'
          AND ep.payload->>'sourceEventType'='movement.completed' AND ep.payload->>'label'='direct'
          AND b.payload->'proposition'->>'subject'='${shelter}' AND b.payload->'proposition'->>'relation'='shelters'`),
      );
      expect(sources).toHaveLength(1);
      const { episode, belief } = sources[0]!;
      const advice =
        number === 1 ? "Use the den for cover." : "Use the porch when the den is gone.";
      const proposal = {
        guide: {
          title: "Where to shelter in rain",
          audience: { kind: "actor", actorId: elder },
          changes: {
            what: number === 1 ? "First edition" : "Use the porch",
            why:
              number === 1
                ? "I reached the den in rain."
                : "The den was retired and I reached the porch in rain.",
          },
        },
        sentences: [
          {
            text: advice,
            cites: [episode, belief],
            confidence: 7000,
            limits: "For rain in the fixture neighborhood",
          },
        ],
      };
      const alias = productionAliases("consolidation.summary", "unused")[0]!;
      const adapter = new ScriptedModelProvider({
        [alias.routes[0]!.id]: [
          {
            kind: "reply",
            chunks: [JSON.stringify(proposal)],
            inputTokens: 100,
            outputTokens: 100,
          },
        ],
      });
      const gateway = createModelGateway({
        aliases: [{ ...alias, routes: [alias.routes[0]!] }],
        adapters: { "vercel-ai-gateway": adapter },
        budget: new InMemoryModelBudget(() => 1_000_000),
        accounting: { record: () => undefined },
      });
      await owner.withSqlClient(async (client) => {
        const ports = {
          store: new PostgreSqlConsolidationStore(client),
          policy: DEFAULT_CONSOLIDATION_POLICY,
          beliefPolicy: DEFAULT_BELIEF_POLICY,
          decider: undefined,
          summarize: consolidationSummaryRoute(gateway, scope),
        };
        const opened = await openConsolidation(ports, {
          scope,
          simulationTime: start + number * day,
        });
        if (opened.status !== "opened") throw new Error(`elder guide job ${opened.status}`);
        const job = await runConsolidation(ports, scope, opened.job.consolidationId);
        expect(job.state, JSON.stringify(job)).toBe("committed");
      });
      expect(adapter.calls).toHaveLength(1);
      const read = () =>
        owner.sql(
          `SELECT v.content FROM clockgrove.actor_document_versions v JOIN clockgrove.actor_documents d USING (tenant_id,world_id,timeline_id,document_id) WHERE d.actor_id='${elder}' AND d.kind='field-guide' AND v.version=${number}`,
        );
      const content = await read();
      for (const expected of [advice, elder, episode, belief, proposal.guide.changes.why])
        expect(content).toContain(expected);
      return { read, content };
    };
    await move("leave-den", 17_000n);
    await advance("arrive-outside", 6000);
    await command("rain", "world.weather.set", { schemaVersion: 2, rainIntensity: 9000 });
    await advance("rainy-return", 120000);
    const first = await edition(1, "fixture.den");
    await command("retire-den", "object.retire", {
      schemaVersion: 1,
      objectId: "fixture.den",
      disposition: "discard",
    });
    await move("leave-retired-den", 10_500n);
    await advance("near-porch", 150000);
    await command("storm", "world.weather.set", { schemaVersion: 2, rainIntensity: 9500 });
    await advance("rainy-alternative", 180000);
    await edition(2, "fixture.porch");
    expect(await first.read()).toBe(first.content);
  });
}, 90_000);
