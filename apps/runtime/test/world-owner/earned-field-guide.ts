import { decodeCanonicalNode, openConsolidation, runConsolidation } from "@clockgrove/application";
import { DEFAULT_BELIEF_POLICY, DEFAULT_CONSOLIDATION_POLICY } from "@clockgrove/kernel";
import {
  createModelGateway,
  InMemoryModelBudget,
  productionAliases,
  ScriptedModelProvider,
} from "@clockgrove/model-gateway";
import { PostgreSqlConsolidationStore } from "@clockgrove/persistence";
import { expect } from "vitest";
import { consolidationSummaryRoute } from "../../src/consolidation.js";
import { advanceCommand } from "../world-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";

export async function earnElderGuideEditions(owner: NativeWorldOwner, secondAdvice?: string) {
  const actorId = "fixture.companion";
  const state = decodeCanonicalNode(
    JSON.parse(await owner.sql("SELECT document::text FROM clockgrove.partition_states")),
  ) as { state: { lifecycle: { entries: unknown[] } } };
  expect(state.state.lifecycle.entries).toContainEqual(
    expect.objectContaining({ objectId: actorId, bornAt: 0n, stageIndex: 3 }),
  );
  const perceptionRoute = `/scene/perception-passes?${new URLSearchParams(owner.scope)}`;
  const perceive = async () => {
    const result = await owner.request(perceptionRoute, null);
    expect(result.status).toBe(200);
  };
  const revisionQuery = "SELECT revision FROM clockgrove.partition_states";
  let sequence = 0;
  const command = async (type: string, payload: object) => {
    const id = `guide-command-${++sequence}`;
    const revision = BigInt(await owner.sql(revisionQuery));
    const submission = {
      ...advanceCommand(owner.world, id, 0n, revision),
      type,
      payload,
    };
    let result = await owner.submit(submission);
    if (
      result.status === 409 &&
      JSON.stringify(result.body) === '{"error":"world_command_conflict","kind":"partition"}'
    ) {
      result = await owner.submit({
        ...submission,
        expected: Object.assign({}, submission.expected, {
          partitionRevision: BigInt(await owner.sql(revisionQuery)),
        }),
      });
    }
    expect(result, JSON.stringify(result)).toMatchObject({ status: 200 });
    await perceive();
  };
  const moveToShelter = (y: bigint) =>
    command("movement.start", {
      schemaVersion: 1,
      objectId: actorId,
      destination: {
        kind: "pose",
        pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [9000n, y] },
      },
      unitsPerSecond: 1000n,
    });
  await moveToShelter(18000n);
  await command("world.weather.set", { schemaVersion: 2, rainIntensity: 9000 });
  const scope = { ...owner.scope, actorId };
  const alias = productionAliases("consolidation.summary", "unused")[0]!;
  let calls = 0;
  const editions: string[] = [];
  for (const [index, destination] of [
    [1, "fixture.den"],
    [2, "fixture.porch"],
  ] as const) {
    if (index === 2) {
      await command("object.retire", {
        schemaVersion: 1,
        objectId: "fixture.den",
        disposition: "discard",
      });
      await moveToShelter(10000n);
    }
    expect(
      (
        await owner.submit(
          advanceCommand(
            owner.world,
            `guide-advance-${index}`,
            112n * 86_400_000n + (index === 1 ? 120_000n : 600_000n),
            BigInt(await owner.sql(revisionQuery)),
          ),
        )
      ).status,
    ).toBe(200);
    await perceive();
    const evidence = JSON.parse(
      await owner.sql(
        `SELECT json_agg(json_build_object('id',event_id,'payload',payload)) FROM clockgrove.cognitive_events WHERE actor_id='${actorId}' AND (event_type='EpisodeRecorded' AND payload->>'sourceEventType'='movement.completed' OR event_type='BeliefRevised' AND payload->'proposition'->>'relation'='shelters' AND payload->'proposition'->>'subject'='${destination}')`,
      ),
    ) as { id: string; payload: Record<string, unknown> }[];
    const belief = evidence.find(
      (item) =>
        (item.payload.proposition as { subject?: string } | undefined)?.subject === destination,
    )!;
    expect(belief.payload.provenance).toMatchObject({
      ownerActorId: actorId,
      acquisition: "direct-perception",
    });
    const episode = evidence.find(
      (item) =>
        item.payload.episodeId === belief.payload.episodeId &&
        item.payload.sourceEventType === "movement.completed",
    )!;
    expect(episode.payload.participants).toContain(actorId);
    const advice =
      index === 2 && secondAdvice !== undefined ? secondAdvice : `Shelter in ${destination}.`;
    const proposal = {
      guide: {
        title: "Where to shelter in rain",
        audience: { kind: "actor", actorId },
        changes: {
          what: index === 1 ? "First edition" : "Use the porch instead of the den",
          why:
            index === 1 ? "Observed dry shelter" : "The den was retired; the porch now shelters me",
        },
      },
      sentences: [
        {
          text: advice,
          cites: [episode.id, belief.id],
          confidence: 7500,
          limits: "While this shelter remains available in rain",
        },
      ],
    };
    const provider = new ScriptedModelProvider({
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
      adapters: { "vercel-ai-gateway": provider },
      budget: new InMemoryModelBudget(() => 1_000_000),
      accounting: { record: () => undefined },
    });
    await owner.withSqlClient(async (client) => {
      const ports = {
        store: new PostgreSqlConsolidationStore(client),
        policy: DEFAULT_CONSOLIDATION_POLICY,
        beliefPolicy: DEFAULT_BELIEF_POLICY,
        decider: undefined,
        summarize: consolidationSummaryRoute(gateway, {
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          actorId,
        }),
      };
      const simulationTime =
        Number(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events")) +
        index * DEFAULT_CONSOLIDATION_POLICY.cadenceMs;
      const opened = await openConsolidation(ports, { scope, simulationTime });
      if (opened.status !== "opened") throw new Error(opened.status);
      expect((await runConsolidation(ports, scope, opened.job.consolidationId)).state).toBe(
        "committed",
      );
    });
    calls += provider.calls.length;
    const content = await owner.sql(
      `SELECT content FROM clockgrove.actor_document_versions WHERE version=${index}`,
    );
    expect(content).toContain(
      `${advice} [event:${episode.id}] [event:${belief.id}] Confidence: 7500/10000; limits: While this shelter remains available in rain`,
    );
    const projected = JSON.parse(
      await owner.sql(`SELECT clockgrove.recipient_guide_edition(actor_id,document_id,version,summary_evidence)
        FROM clockgrove.actor_document_versions WHERE version=${index}`),
    );
    expect(projected).toEqual({
      documentId: expect.any(String),
      authorActorId: actorId,
      version: index,
      title: proposal.guide.title,
      changes: proposal.guide.changes,
      sentences: [
        {
          text: advice,
          confidence: 7500,
          limits: "While this shelter remains available in rain",
          citationOrdinals: [1, 2],
        },
      ],
    });
    editions.push(content);
  }
  expect(calls).toBe(2);
  expect(editions[1]).toContain("Changed: Use the porch instead of the den");
  expect(
    await owner.sql("SELECT content FROM clockgrove.actor_document_versions WHERE version=1"),
  ).toBe(editions[0]);

  return { author: actorId, editions };
}
