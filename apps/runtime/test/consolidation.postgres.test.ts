import { readFileSync, writeFileSync } from "node:fs";

import {
  type ConsolidationPorts,
  type ConsolidationStore,
  openConsolidation,
  replayConsolidation,
  runConsolidation,
  runConsolidationStep,
} from "@clockgrove/application";
import {
  type CognitiveEventDraft,
  ConsolidationRefusal,
  decodeOpaqueId,
} from "@clockgrove/contracts";
import {
  beliefIdOf,
  beliefRevisionId,
  canonicalBytes,
  checkConsolidationProposals,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_CONSOLIDATION_POLICY,
  sha256Hex,
} from "@clockgrove/kernel";
import {
  createModelGateway,
  decisionAlias,
  InMemoryModelBudget,
  productionAliases,
  ScriptedDecider,
  type ScriptedDecisionStep,
  ScriptedModelProvider,
} from "@clockgrove/model-gateway";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import {
  BeliefRouteError,
  PostgreSqlActorDocuments,
  PostgreSqlCognitiveJournal,
  PostgreSqlConsolidationStore,
  PostgreSqlJournal,
  withClientTransaction,
} from "@clockgrove/persistence";
import { describe, expect, it } from "vitest";
import {
  CONSOLIDATION_CASE,
  scoreConsolidation,
  // @ts-expect-error -- repository-local JavaScript evaluation has no declaration file.
} from "../../../scripts/eval-consolidation.mjs";
import { consolidationSummaryRoute } from "../src/consolidation.js";
import { gatewayShadowDecider } from "../src/decision-shadow.js";
import {
  authorization,
  type JournalDatabase,
  journalRequest,
  openJournalDatabase,
  run,
} from "./journal-request.js";

const TENANT = "tenant-j-a";
const WORLD = "world-j-a";
const TIMELINE = "timeline-j-a";
const KEEPER = "fixture.keeper";
const DISH = "fixture.snack-dish";
const scope = {
  tenantId: TENANT,
  worldId: WORLD,
  timelineId: TIMELINE,
  spaceId: "space-j-a",
  actorId: KEEPER,
};
const DAY = 86_400_000;
const hash = (value: unknown) => `sha256:${sha256Hex(canonicalBytes(value))}`;
const json = (value: unknown) => `'${JSON.stringify(value)}'::jsonb`;

const provenance = (sources: unknown[]) => ({
  ownerActorId: KEEPER,
  sources,
  acquisition: "direct-perception",
  epistemic: "direct",
  policyVersion: "p1",
  modelVersion: "none",
});
const episode = (n: number, simulationTime: number) => ({
  episodeId: `episode-${n}`,
  provenance: provenance([
    { kind: "perception", id: `perception-${n}`, revision: 1 },
    { kind: "event", id: `event-consumed-${n}`, revision: 1 },
  ]),
  label: "direct",
  perceptionIds: [`perception-${n}`],
  sourceEventId: `event-consumed-${n}`,
  sourceEventType: "resource.consumed",
  salience: { policyVersion: "p1", score: 5000, threshold: 1000, reason: "consumed" },
  simulationTime,
  place: { spaceId: "space-j-a", regionIds: [] },
  participants: [KEEPER, DISH],
});
const proposition = { subject: DISH, relation: "relieves-hunger", object: KEEPER } as const;
const BELIEF = beliefIdOf(WORLD, KEEPER, proposition);
const belief = {
  beliefId: BELIEF,
  provenance: provenance([{ kind: "event", id: "episode-event-1", revision: 1 }]),
  proposition,
  confidence: 7500,
  status: "active",
  revision: 1,
  previousRevisionId: null,
  episodeId: "episode-1",
  evidence: "supports",
  simulationTime: 2000,
};
// The belief is older than episodes 2 and 3, so each of them is one candidate.
const seeded = [
  { eventId: "episode-event-1", type: "EpisodeRecorded", payload: episode(1, 1000) },
  { eventId: beliefRevisionId(BELIEF, TIMELINE, 1), type: "BeliefRevised", payload: belief },
  { eventId: "episode-event-2", type: "EpisodeRecorded", payload: episode(2, 3000) },
  { eventId: "episode-event-3", type: "EpisodeRecorded", payload: episode(3, 4000) },
] as const;
const REVISED = [2, 3].map((revision) => beliefRevisionId(BELIEF, TIMELINE, revision)).sort();

async function seed(database: JournalDatabase): Promise<void> {
  const request = journalRequest("a", "seed", "public_scene", [
    "public_scene",
    "private_cognition",
  ]);
  await run(new PostgreSqlJournal(database.clients[0]!), request);
  const rows = seeded.map(
    ({ eventId, type, payload }, index) =>
      `('${TENANT}', '${WORLD}', '${TIMELINE}', '${KEEPER}', ${index + 1}, '${eventId}', '${type}', 2,
        ${payload.simulationTime}, 'private_cognition', ${json(payload)}, '${hash(payload)}',
        'system:world:${WORLD}', 'command-seed', 'authority-seed')`,
  );
  await database.truth(
    `INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
       event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
       principal_id, command_id, authority_decision_id) VALUES ${rows.join(", ")};
     INSERT INTO clockgrove.actor_beliefs (tenant_id, world_id, timeline_id, actor_id, belief_id, revision,
       revision_event_id, confidence, status, payload, principal_id)
     VALUES ('${TENANT}', '${WORLD}', '${TIMELINE}', '${KEEPER}', '${BELIEF}', 1, '${seeded[1].eventId}',
       7500, 'active', ${json(belief)}, 'system:world:${WORLD}')`,
  );
}

const SUPPORTS: ScriptedDecisionStep = {
  kind: "answer",
  answer: { type: "choice", label: "supports", confidence: 0.9 },
};

/** A seeded fresh database and ports whose decider plays `script` through the model gateway. */
async function world(
  script: readonly ScriptedDecisionStep[] = [SUPPORTS, SUPPORTS],
  store: (client: PostgreSqlClient) => ConsolidationStore = (client) =>
    new PostgreSqlConsolidationStore(client),
) {
  const database = await openJournalDatabase(1);
  await seed(database);
  const alias = decisionAlias({ alias: "consolidation-evidence", model: "scripted/consolidation" });
  const decider = new ScriptedDecider({ [alias.route.id]: script });
  const gateway = createModelGateway({
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: { "vercel-ai-gateway": decider },
    budget: new InMemoryModelBudget(() => 1_000_000),
    accounting: { record: () => undefined },
  });
  const ports: ConsolidationPorts = {
    store: store(database.clients[0]!),
    decider: gatewayShadowDecider(gateway, { tenantId: TENANT, worldId: WORLD, actorId: KEEPER }),
    policy: DEFAULT_CONSOLIDATION_POLICY,
    beliefPolicy: DEFAULT_BELIEF_POLICY,
  };
  return { database, decider, ports };
}

async function openJob(ports: ConsolidationPorts, simulationTime = 10_000) {
  const opened = await openConsolidation(ports, { scope, simulationTime });
  if (opened.status !== "opened") throw new Error(`expected opened, got ${opened.status}`);
  return opened.job.consolidationId;
}

const committedEvents = (database: JournalDatabase) =>
  database.truth(
    `SELECT string_agg(event_id || ' ' || event_type || ' ' || payload_hash || ' ' || payload::text, ';'
       ORDER BY event_id) FROM clockgrove.cognitive_events WHERE command_id <> 'command-seed'`,
  );
const counts = (database: JournalDatabase) =>
  database.truth(
    `SELECT count(*) || '/' || count(DISTINCT event_id) || '/'
       || count(*) FILTER (WHERE event_type = 'ConsolidationRecorded') FROM clockgrove.cognitive_events`,
  );

describe("consolidation jobs over PostgreSQL", () => {
  it(CONSOLIDATION_CASE, async () => {
    const corpus = JSON.parse(
      readFileSync(
        new URL("../../../tests/evals/consolidation/corpus/corpus.json", import.meta.url),
        "utf8",
      ),
    ) as {
      id: string;
      sources: { eventId: string; episodeId: string; sourceEventType: string; reason: string }[];
      expected: { text: string; cites: string[] }[];
      providerReply: { sentences: { text: string; cites: string[] }[] };
      contradictions: string[][];
    };
    const { database, ports } = await world([]);
    try {
      // Two incompatible reports about the same time remain testimony, never physical truth.
      const sources = corpus.sources.map((source, index) => ({
        ...episode(index + 4, 3500),
        episodeId: source.episodeId,
        label: "hearsay",
        provenance: {
          ...episode(index + 4, 3500).provenance,
          acquisition: "testimony",
          epistemic: "hearsay",
        },
        sourceEventType: source.sourceEventType,
        salience: { ...episode(index + 4, 3500).salience, reason: source.reason },
      }));
      for (const [index, payload] of sources.entries()) {
        await database.truth(`INSERT INTO clockgrove.cognitive_events
          (tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,schema_version,
           simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
          VALUES ('${TENANT}','${WORLD}','${TIMELINE}','${KEEPER}',${index + 5},'${corpus.sources[index]!.eventId}',
          'EpisodeRecorded',2,3500,'private_cognition',${json(payload)},'${hash(payload)}',
          'system:world:${WORLD}','command-seed','authority-seed')`);
      }
      const alias = productionAliases("consolidation.summary", "unused")[0]!;
      const provider = new ScriptedModelProvider({
        [alias.routes[0]!.id]: [
          {
            kind: "reply",
            chunks: [JSON.stringify(corpus.providerReply)],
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
      const generated = {
        ...ports,
        decider: undefined,
        summarize: consolidationSummaryRoute(gateway, {
          tenantId: TENANT,
          worldId: WORLD,
          actorId: KEEPER,
        }),
      };
      const id = await openJob(generated, 4000);
      expect((await runConsolidation(generated, scope, id)).state).toBe("committed");
      const job = (await ports.store.read(scope, id))!;
      const evidence = JSON.parse(
        await database.truth(
          "SELECT summary_evidence::text FROM clockgrove.actor_document_versions",
        ),
      ) as { sentences: { text: string; cites: string[] }[] };
      const observation = { id: corpus.id, consolidationId: id, sentences: evidence.sentences };
      // Export actual adopted evidence before scoring so regressions still produce a failed report.
      if (process.env.CLOCKGROVE_CONSOLIDATION_OBSERVATIONS)
        writeFileSync(
          process.env.CLOCKGROVE_CONSOLIDATION_OBSERVATIONS,
          JSON.stringify(observation),
        );
      expect(evidence.sentences).toEqual(corpus.expected);
      expect(scoreConsolidation(corpus, observation)).toMatchObject({
        faithfulness: 1,
        citationCoverage: 1,
        passed: true,
      });
      // Each side is independently necessary, including a summary that cites both but drops a claim.
      for (const index of [0, 1]) {
        const sentences = evidence.sentences.filter((_, position) => position !== index);
        expect(scoreConsolidation(corpus, { sentences })).toMatchObject({
          faithfulness: 0.5,
          citationCoverage: 0.5,
          passed: false,
        });
        expect(
          scoreConsolidation(corpus, {
            sentences: [{ ...sentences[0], cites: corpus.contradictions[0] }],
          }).passed,
        ).toBe(false);
      }
      for (const sentences of [
        evidence.sentences.map((sentence) => ({ ...sentence, cites: [] })),
        evidence.sentences.map((sentence) => ({ ...sentence, cites: ["episode-event-1"] })),
        [{ text: "Both witnesses agreed the dish was full.", cites: corpus.contradictions[0] }],
      ])
        expect(scoreConsolidation(corpus, { sentences }).passed).toBe(false);
      expect(JSON.stringify(provider.calls[0])).toContain("testimony.dish-full");
      expect(JSON.stringify(provider.calls[0])).toContain("testimony.dish-empty");
      const stored = await ports.store.payloads(
        scope,
        job.manifest!.items.map((item) => item.eventId),
      );
      expect(
        replayConsolidation(job, stored, ports.beliefPolicy, await ports.store.committedEvents(job))
          .matches,
      ).toBe(true);
      expect((await runConsolidation(generated, scope, id)).state).toBe("committed");
      expect(provider.calls).toHaveLength(1);
    } finally {
      await database.close();
    }
  }, 60_000);

  it("generates and atomically adopts recorded cited model summaries without calling the model on replay", async () => {
    const { database, ports } = await world();
    try {
      const proposal = {
        sentences: [
          { text: "The keeper ate a snack.", cites: ["episode-event-1"] },
          { text: "The keeper later ate another snack.", cites: ["episode-event-2"] },
        ],
      };
      const alias = productionAliases("consolidation.summary", "unused")[0]!;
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
      const generated: ConsolidationPorts = {
        ...ports,
        summarize: consolidationSummaryRoute(gateway, {
          tenantId: TENANT,
          worldId: WORLD,
          actorId: KEEPER,
        }),
      };
      const id = await openJob(generated, 4000);
      expect((await runConsolidation(generated, scope, id)).state).toBe("committed");
      const job = (await ports.store.read(scope, id))!;
      expect(job.summary).toEqual(proposal);
      expect(
        await database.truth(
          "SELECT kind || '/' || current_version FROM clockgrove.actor_documents",
        ),
      ).toBe("summary/1");
      expect(
        await database.truth("SELECT summary_withheld FROM clockgrove.actor_document_versions"),
      ).toBe("f");
      expect(await database.truth("SELECT content FROM clockgrove.actor_document_versions")).toBe(
        "The keeper ate a snack. [event:episode-event-1]\nThe keeper later ate another snack. [event:episode-event-2]",
      );
      const stored = await ports.store.payloads(scope, [
        ...job.manifest!.items.map((item) => item.eventId),
        ...(job.manifest!.maintenance?.sources.map((item) => item.eventId) ?? []),
      ]);
      expect(
        replayConsolidation(job, stored, ports.beliefPolicy, await ports.store.committedEvents(job))
          .matches,
      ).toBe(true);
      expect((await runConsolidation(generated, scope, id)).state).toBe("committed");
      expect(provider.calls).toHaveLength(1);
    } finally {
      await database.close();
    }
  }, 60_000);

  it("adopts only bounded, cited actor summaries through the world system document writer", async () => {
    const { database, ports } = await world([]);
    try {
      const id = await openJob(ports, 4000);
      expect((await runConsolidationStep(ports, scope, id)).state).toBe("manifested");
      const documents = new PostgreSqlActorDocuments(database.clients[0]!);
      const auth = {
        ...authorization("a", ["private_cognition"]),
        tenantId: decodeOpaqueId(TENANT, "TenantId"),
        principalId: decodeOpaqueId(`system:world:${WORLD}`, "PrincipalId"),
      };
      const request = {
        ...scope,
        principalId: auth.principalId,
        changeSetId: "summary-one",
        consolidationId: id,
        path: "summaries/snack.md",
        proposal: { sentences: [{ text: "The keeper ate a snack.", cites: ["episode-event-1"] }] },
      };
      const first = await documents.summarize(auth, request);
      expect(first.status).toBe("committed");
      expect(
        await database.truth(
          "SELECT kind || '/' || write_class || '/' || current_version FROM clockgrove.actor_documents",
        ),
      ).toBe("summary/governed/1");
      expect(
        await database.truth(
          "SELECT content FROM clockgrove.actor_document_versions WHERE version=1",
        ),
      ).toBe("The keeper ate a snack. [event:episode-event-1]");
      expect(
        await database.truth(
          "SELECT principal_id FROM clockgrove.document_change_sets WHERE change_set_id='summary-one'",
        ),
      ).toBe("system:world:world-j-a");
      const quoted = "The keeper said “I ate.” The bowl was empty.";
      const lineBreak = "The keeper ate\u2028a snack.";
      for (const [name, proposal, code] of [
        [
          "uncited",
          { sentences: [{ text: "The keeper ate a snack.", cites: [] }] },
          "document_scope_refused",
        ],
        [
          "foreign",
          { sentences: [{ text: "Another actor ate.", cites: ["foreign-private-event"] }] },
          "document_scope_refused",
        ],
        [
          "extra",
          {
            sentences: [{ text: "The keeper ate. The bowl vanished.", cites: ["episode-event-1"] }],
          },
          "document_scope_refused",
        ],
        [
          "quoted-sentences",
          {
            sentences: [{ text: quoted, cites: ["episode-event-1"] }],
          },
          "document_scope_refused",
        ],
        [
          "unicode-line",
          { sentences: [{ text: lineBreak, cites: ["episode-event-1"] }] },
          "document_scope_refused",
        ],
        [
          "large",
          { sentences: [{ text: `${"é".repeat(2048)}.`, cites: ["episode-event-1"] }] },
          "document_too_large",
        ],
      ] as const) {
        expect(
          await documents.summarize(auth, {
            ...request,
            changeSetId: name,
            expectedVersion: 1,
            proposal,
          }),
        ).toEqual({ status: "refused", changeSetId: name, operation: 1, code });
      }
      expect(
        await database.truth(
          "SELECT count(*) FROM clockgrove.document_change_sets WHERE status='refused' AND change_set_id IN ('uncited','foreign','extra','quoted-sentences','unicode-line','large')",
        ),
      ).toBe("6");
      expect(
        await documents.change(auth, {
          ...scope,
          principalId: auth.principalId,
          personaId: null,
          changeSetId: "generic-summary",
          proposer: { kind: "operator" },
          operations: [
            { op: "patch", path: request.path, expectedVersion: 1, content: "Uncited material." },
          ],
        }),
      ).toMatchObject({ status: "refused", code: "write_class_refused" });
      expect(
        await documents.summarize(
          { ...auth, principalId: decodeOpaqueId("principal-j-a", "PrincipalId") },
          {
            ...request,
            changeSetId: "read-ceiling-summary",
            principalId: "principal-j-a",
          },
        ),
      ).toMatchObject({ status: "refused", code: "write_class_refused" });
      for (const [content, evidenceText] of [
        ["Forged.", "The keeper ate a snack."],
        [`${quoted} [event:episode-event-1]`, quoted],
        [`${lineBreak} [event:episode-event-1]`, lineBreak],
      ]) {
        await expect(
          withClientTransaction(database.clients[0]!, { authorization: auth }, () =>
            database.clients[0]!.query(
              `INSERT INTO clockgrove.actor_document_versions
              (tenant_id,document_id,version,world_id,timeline_id,actor_id,state,content,byte_length,
                source_hash,change_set_id,summary_evidence)
              SELECT tenant_id,document_id,2,world_id,timeline_id,actor_id,'active',$1::text,
                octet_length($1::text),encode(sha256(convert_to($1::text,'UTF8')),'hex'),change_set_id,
                jsonb_set(summary_evidence,'{sentences,0,text}',to_jsonb($2::text))
              FROM clockgrove.actor_document_versions WHERE version=1`,
              [content, evidenceText],
            ),
          ),
        ).rejects.toMatchObject({ code: "CG023" });
      }
      expect(
        await documents.summarize(auth, {
          ...request,
          changeSetId: "summary-two",
          expectedVersion: 1,
          proposal: {
            sentences: [{ text: "The keeper remembered the snack.", cites: ["episode-event-1"] }],
          },
        }),
      ).toMatchObject({ status: "committed" });
      expect(
        await database.truth(
          "SELECT string_agg(version::text, ',' ORDER BY version) FROM clockgrove.actor_document_versions",
        ),
      ).toBe("1,2");
      expect(
        await database.truth(
          "SELECT content FROM clockgrove.actor_document_versions WHERE version=1",
        ),
      ).toBe("The keeper ate a snack. [event:episode-event-1]");
    } finally {
      await database.close();
    }
  });

  it("freezes only evidence at or before the delayed job simulation time", async () => {
    const { database, ports } = await world([]);
    try {
      const quiet = { ...ports, decider: undefined };
      // A later job already advanced the durable head before this delayed slot is manifested.
      const later = await openJob(quiet, DAY * 8);
      expect((await runConsolidation(quiet, scope, later)).state).toBe("committed");
      expect(
        Number(await database.truth("SELECT revision FROM clockgrove.actor_beliefs")),
      ).toBeGreaterThan(1);
      const id = await openJob(quiet, 2500);
      expect((await runConsolidation(quiet, scope, id)).state).toBe("committed");
      const job = (await quiet.store.read(scope, id))!;
      expect(job.manifest!.items.map((item) => item.eventId)).toEqual([
        seeded[1].eventId,
        seeded[0].eventId,
      ]);
      expect(job.manifest!.maintenance!.sources.map((item) => item.eventId)).toEqual([
        seeded[0].eventId,
        seeded[1].eventId,
      ]);
      expect(job.decisions).toEqual([]);
      expect(job.committedEventIds).toEqual([]);
    } finally {
      await database.close();
    }
  }, 30_000);
  it("atomically decays quiet beliefs, consolidates revisions and preserves inaccessible evidence with replay", async () => {
    const { database, ports } = await world([]);
    try {
      const quiet = {
        ...ports,
        decider: undefined,
        policy: { ...ports.policy, revisionLimit: 1, salienceFloor: 6000 },
      };
      const before = await database.truth(
        "SELECT string_agg(event_id || payload_hash || payload::text, ';' ORDER BY event_id) FROM clockgrove.cognitive_events",
      );
      const id = await openJob(quiet, DAY * 8);
      expect((await runConsolidation(quiet, scope, id)).state).toBe("committed");
      expect(
        await database.truth(
          "SELECT confidence || '/' || status || '/' || revision FROM clockgrove.actor_beliefs",
        ),
      ).toBe("6500/consolidated/3");
      expect(
        await database.truth(
          "SELECT count(*) FROM clockgrove.cognitive_events WHERE event_type = 'EpisodeAccessibilityChanged'",
        ),
      ).toBe("3");
      expect(
        await database.truth(
          "SELECT string_agg(event_id || payload_hash || payload::text, ';' ORDER BY event_id) FROM clockgrove.cognitive_events WHERE actor_sequence <= 4",
        ),
      ).toBe(before);
      const job = (await quiet.store.read(scope, id))!;
      const stored = await quiet.store.payloads(scope, [
        ...job.manifest!.items.map((item) => item.eventId),
        ...job.manifest!.maintenance!.sources.map((item) => item.eventId),
      ]);
      const committed = await quiet.store.committedEvents(job);
      const replay = replayConsolidation(job, stored, DEFAULT_BELIEF_POLICY, committed);
      expect(replay.drafts.map((draft) => canonicalBytes(draft.payload))).toEqual(
        committed.map((event) => canonicalBytes(event.payload)),
      );
      expect(replay.drafts.map((draft) => draft.payloadHash)).toEqual(
        committed.map((event) => hash(event.payload)),
      );
      const confidenceChanged = committed.map((event) => {
        if (event.type !== "BeliefRevised") return event;
        const payload = { ...event.payload, confidence: 6501 };
        return { ...event, payload, payloadHash: hash(payload) };
      });
      expect(confidenceChanged.map((event) => event.eventId)).toEqual(
        committed.map((event) => event.eventId),
      );
      expect(
        replayConsolidation(job, stored, DEFAULT_BELIEF_POLICY, confidenceChanged).matches,
      ).toBe(false);
      const missingRecord = committed.filter((event) => event.type !== "ConsolidationRecorded");
      expect(replayConsolidation(job, stored, DEFAULT_BELIEF_POLICY, missingRecord).matches).toBe(
        false,
      );
      const alteredRecord = committed.map((event) =>
        event.type === "ConsolidationRecorded"
          ? { ...event, payload: { ...event.payload, manifestHash: "changed" } }
          : event,
      );
      expect(replayConsolidation(job, stored, DEFAULT_BELIEF_POLICY, alteredRecord).matches).toBe(
        false,
      );
      expect(() =>
        replayConsolidation(
          { ...job, manifestHash: "changed" },
          stored,
          DEFAULT_BELIEF_POLICY,
          committed,
        ),
      ).toThrow(expect.objectContaining({ code: "consolidation-manifest-changed" }));
      expect(replay.matches).toBe(true);
      expect(
        replay.drafts
          .filter((draft) => draft.type === "BeliefRevised")
          .map((draft) => [draft.payload.confidence, draft.payload.status]),
      ).toEqual([
        [6500, "weakened"],
        [6500, "consolidated"],
      ]);
      expect(
        replay.drafts.find((draft) => draft.payload.status === "consolidated")?.payload
          .revisionSummary,
      ).toEqual({
        count: 2,
        firstRevisionId: seeded[1].eventId,
        lastRevisionId: beliefRevisionId(BELIEF, TIMELINE, 2),
        netConfidenceChange: -1000,
        revisionIds: [seeded[1].eventId, beliefRevisionId(BELIEF, TIMELINE, 2)],
      });
      expect((await runConsolidation(quiet, scope, id)).state).toBe("committed");
      expect(await database.truth("SELECT count(*) FROM clockgrove.cognitive_events")).toBe("10");
    } finally {
      await database.close();
    }
  }, 30_000);
  it("reserves accessibility writes for the world system and retains cited rows beside a consolidated head", async () => {
    const database = await openJournalDatabase(1);
    try {
      await seed(database);
      const client = database.clients[0]!;
      const consolidationId = `consolidation:${"c".repeat(64)}`;
      const firstRevisionId = seeded[1].eventId;
      const provenance = {
        ownerActorId: KEEPER,
        sources: [consolidationId, firstRevisionId, "episode-event-1"].map((id) => ({
          kind: "event",
          id,
          revision: 1,
        })),
        acquisition: "consolidation",
        epistemic: "inferred",
        policyVersion: "p1",
        modelVersion: "none",
      };
      const payload = {
        episodeId: "episode-1",
        accessibility: "inaccessible",
        consolidationId,
        provenance,
        simulationTime: DAY,
      };
      const draft: CognitiveEventDraft = {
        eventId: decodeOpaqueId("episode-accessibility-1", "EventId"),
        type: "EpisodeAccessibilityChanged",
        schemaVersion: 1,
        actorId: KEEPER,
        simulationTime: BigInt(DAY),
        privacyClass: "private_cognition",
        payload,
        payloadHash: hash(payload),
      };
      const fixtureAuth = authorization("a", ["private_cognition"]);
      const auth = {
        ...fixtureAuth,
        tenantId: decodeOpaqueId(fixtureAuth.tenantId, "TenantId"),
        principalId: decodeOpaqueId(fixtureAuth.principalId, "PrincipalId"),
      };
      const journal = new PostgreSqlCognitiveJournal(client);
      await expect(
        journal.append(
          auth,
          scope,
          { commandId: "command-seed", authorityDecisionId: "authority-seed" },
          [draft],
        ),
      ).rejects.toBeInstanceOf(BeliefRouteError);
      const insert = (
        eventId: string,
        type: string,
        version: number,
        sequence: number,
        body: unknown,
        principalId: string,
      ) =>
        client.query(
          `INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence, event_id, event_type, schema_version,
          simulation_time, privacy_class, payload, payload_hash, principal_id, command_id, authority_decision_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'private_cognition',$10::jsonb,$11,$12,'command-seed','authority-seed')`,
          [
            TENANT,
            WORLD,
            TIMELINE,
            KEEPER,
            sequence,
            eventId,
            type,
            version,
            DAY,
            JSON.stringify(body),
            hash(body),
            principalId,
          ],
        );
      await expect(
        withClientTransaction(client, { authorization: auth }, () =>
          insert(draft.eventId, draft.type, 1, 5, payload, auth.principalId),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      const old = await database.truth(
        "SELECT string_agg(event_id || payload_hash || payload::text, ';' ORDER BY event_id) FROM clockgrove.cognitive_events",
      );
      const head = {
        ...belief,
        provenance,
        consolidationId,
        status: "consolidated",
        revision: 2,
        previousRevisionId: firstRevisionId,
        revisionSummary: {
          count: 1,
          firstRevisionId,
          lastRevisionId: firstRevisionId,
          netConfidenceChange: 0,
          revisionIds: [firstRevisionId],
        },
        simulationTime: DAY,
      };
      const system = {
        ...auth,
        principalId: decodeOpaqueId(`system:world:${WORLD}`, "PrincipalId"),
      };
      await withClientTransaction(client, { authorization: system }, async () => {
        await insert(draft.eventId, draft.type, 1, 5, payload, system.principalId);
        const revisionId = beliefRevisionId(BELIEF, TIMELINE, 2);
        await insert(revisionId, "BeliefRevised", 2, 6, head, system.principalId);
        await client.query(
          `UPDATE clockgrove.actor_beliefs SET revision=2, revision_event_id=$1, status='consolidated', payload=$2::jsonb WHERE tenant_id=$3 AND belief_id=$4`,
          [revisionId, JSON.stringify(head), TENANT, BELIEF],
        );
      });
      expect(
        await database.truth(
          "SELECT string_agg(event_id || payload_hash || payload::text, ';' ORDER BY event_id) FROM clockgrove.cognitive_events WHERE actor_sequence <= 4",
        ),
      ).toBe(old);
      expect(
        await database.truth("SELECT revision || '/' || status FROM clockgrove.actor_beliefs"),
      ).toBe("2/consolidated");
      const read = await journal.readActor(auth, scope, KEEPER, { limit: 10 });
      expect(read.find((event) => event.eventId === draft.eventId)?.payload).toEqual(payload);
      expect(read.find((event) => event.eventId === firstRevisionId)?.payload).toEqual(belief);
    } finally {
      await database.close();
    }
  });

  it("freezes the keeper's manifest, refuses an uncited source and commits byte-identical proposals and events in two databases, replayed without a model", async () => {
    const [a, b] = [await world(), await world()];
    try {
      const ids = [];
      for (const { ports } of [a, b]) {
        const id = await openJob(ports);
        expect(await runConsolidation(ports, scope, id)).toEqual({
          state: "committed",
          step: "commit",
        });
        ids.push(id);
      }
      const [jobA, jobB] = await Promise.all([
        a.ports.store.read(scope, ids[0]!),
        b.ports.store.read(scope, ids[1]!),
      ]);
      const manifest = {
        maintenance: {
          policy: DEFAULT_CONSOLIDATION_POLICY,
          sources: seeded.map(({ eventId, payload }) => ({
            eventId,
            payload,
            payloadHash: hash(payload),
            simulationTime: payload.simulationTime,
          })),
        },
        schemaVersion: 1,
        consolidationId: ids[0],
        worldId: WORLD,
        timelineId: TIMELINE,
        actorId: KEEPER,
        slot: 0,
        policyVersion: DEFAULT_CONSOLIDATION_POLICY.policyVersion,
        beliefPolicyVersion: DEFAULT_BELIEF_POLICY.policyVersion,
        modelVersion: "consolidation-evidence",
        items: [...seeded].reverse().map(({ eventId, type, payload }) => ({
          kind: type === "BeliefRevised" ? "belief" : "episode",
          id: "beliefId" in payload ? payload.beliefId : payload.episodeId,
          eventId,
          revision: 1,
          payloadHash: hash(payload),
          simulationTime: payload.simulationTime,
        })),
      };
      expect(jobA!.manifest).toEqual(manifest);
      expect(jobA!.manifestHash).toBe(hash(manifest));
      expect(
        await a.database.truth(
          "SELECT string_agg(payload ->> 'manifestHash', ',') FROM clockgrove.cognitive_events WHERE event_type = 'ConsolidationRecorded'",
        ),
      ).toBe(hash(manifest));
      expect(jobA!.committedEventIds).toEqual(REVISED);

      const [first] = jobA!.proposals!;
      const uncited = { ...first!, cites: [first!.cites[0]!, "event-outside-manifest"] };
      const check = () => checkConsolidationProposals(jobA!.manifest!, [uncited]);
      expect(check).toThrow(ConsolidationRefusal);
      expect(check).toThrow(expect.objectContaining({ code: "consolidation-uncited-source" }));

      expect(ids[1]).toBe(ids[0]);
      expect(JSON.stringify(jobB!.proposals)).toBe(JSON.stringify(jobA!.proposals));
      expect(jobB!.proposalsHash).toBe(jobA!.proposalsHash);
      expect(await committedEvents(b.database)).toBe(await committedEvents(a.database));
      expect(await counts(a.database)).toBe("7/7/1");

      expect(a.decider.calls).toHaveLength(2);
      const stored = await a.ports.store.payloads(
        scope,
        manifest.items.map((item) => item.eventId),
      );
      const replay = replayConsolidation(
        jobA!,
        stored,
        DEFAULT_BELIEF_POLICY,
        await a.ports.store.committedEvents(jobA!),
      );
      expect(replay.matches).toBe(true);
      expect(replay.proposalsHash).toBe(jobA!.proposalsHash);
      expect(a.decider.calls).toHaveLength(2);
    } finally {
      await Promise.all([a.database.close(), b.database.close()]);
    }
  });

  it("resumes after a crash at each step to one commit, and a route down fails the job leaving cognition as it was", async () => {
    let crash = "";
    const once = (point: string) => {
      if (crash === point) {
        crash = "";
        throw new Error(`crash ${point}`);
      }
    };
    class CrashingStore extends PostgreSqlConsolidationStore {
      override async manifest(...args: Parameters<ConsolidationStore["manifest"]>) {
        const moved = await super.manifest(...args);
        once("manifest");
        return moved;
      }
      override async decide(...args: Parameters<ConsolidationStore["decide"]>) {
        const moved = await super.decide(...args);
        once("decide");
        return moved;
      }
      override async checkpointDecision(
        ...args: Parameters<ConsolidationStore["checkpointDecision"]>
      ) {
        const saved = await super.checkpointDecision(...args);
        once("checkpoint");
        return saved;
      }
      override async commit(...args: Parameters<ConsolidationStore["commit"]>) {
        const outcome = await super.commit(...args);
        once("after-commit");
        return outcome;
      }
    }
    // Throws inside the commit transaction, on the ConsolidationRecorded insert.
    const crashingClient = (client: PostgreSqlClient): PostgreSqlClient => ({
      query: async (text, values) => {
        if (
          text.includes("INSERT INTO clockgrove.cognitive_events") &&
          values?.[5] === "ConsolidationRecorded"
        )
          once("in-commit");
        return client.query(text, values);
      },
    });
    let clean = "";
    for (const point of ["manifest", "checkpoint", "decide", "in-commit", "after-commit"]) {
      const { database, decider, ports } = await world(
        undefined,
        (client) => new CrashingStore(crashingClient(client)),
      );
      try {
        const id = await openJob(ports);
        crash = point;
        await expect(runConsolidation(ports, scope, id)).rejects.toThrow(`crash ${point}`);
        expect((await runConsolidation(ports, scope, id)).state).toBe("committed");
        expect(decider.calls).toHaveLength(2);
        expect((await ports.store.read(scope, id))!.committedEventIds).toEqual(REVISED);
        expect(await counts(database)).toBe("7/7/1");
        const events = await committedEvents(database);
        clean ||= events;
        expect(events).toBe(clean);
      } finally {
        await database.close();
      }
    }

    const down = await world([{ kind: "http", status: 503 }]);
    try {
      const cognition = () =>
        down.database.truth(
          `SELECT (SELECT string_agg(event_id || payload_hash || payload::text, ';' ORDER BY event_id)
                     FROM clockgrove.cognitive_events)
               || '|' || (SELECT string_agg(belief_id || revision || revision_event_id || confidence
                            || status || payload::text, ';') FROM clockgrove.actor_beliefs)`,
        );
      const before = await cognition();
      const id = await openJob(down.ports);
      expect((await runConsolidation(down.ports, scope, id)).state).toBe("failed");
      const job = await down.ports.store.read(scope, id);
      expect([job!.failedStep, job!.reason]).toEqual(["decide", "consolidation-model-failed"]);
      expect(await counts(down.database)).toBe("4/4/0");
      expect(await cognition()).toBe(before);
    } finally {
      await down.database.close();
    }
  });

  it("refuses changed policies or model aliases before making a model call", async () => {
    const { database, decider, ports } = await world();
    try {
      const changedPolicy = {
        ...ports,
        policy: { ...ports.policy, policyVersion: "consolidation@new" },
      };
      const requested = await openJob(ports);
      expect(await runConsolidationStep(changedPolicy, scope, requested)).toEqual({
        state: "failed",
        step: "manifest",
      });
      const variants = [
        changedPolicy,
        { ...ports, beliefPolicy: { ...ports.beliefPolicy, policyVersion: "belief@new" } },
        { ...ports, policy: { ...ports.policy, modelAlias: "another-model" } },
      ];
      for (const [index, changed] of variants.entries()) {
        const id = await openJob(ports, (index + 1) * DAY);
        expect(await runConsolidationStep(ports, scope, id)).toEqual({
          state: "manifested",
          step: "manifest",
        });
        expect(await runConsolidationStep(changed, scope, id)).toEqual({
          state: "failed",
          step: "decide",
        });
        expect((await ports.store.read(scope, id))?.reason).toBe("consolidation-policy-changed");
      }
      expect(decider.calls).toHaveLength(0);
      expect(await counts(database)).toBe("4/4/0");
    } finally {
      await database.close();
    }
  });

  it("opens one job per eligible slot even without new episodes, within budget and only when on", async () => {
    const { database, decider, ports } = await world();
    try {
      const off = { ...ports, policy: { ...DEFAULT_CONSOLIDATION_POLICY, consolidation: false } };
      expect(await openConsolidation(off, { scope, simulationTime: 10_000 })).toEqual({
        status: "off",
      });

      const poor = {
        ...ports,
        policy: { ...DEFAULT_CONSOLIDATION_POLICY, dailyBudgetMicrousd: 1000 },
      };
      const skipped = await openConsolidation(poor, { scope, simulationTime: 10_000 });
      const job = { state: "skipped", reason: "daily-budget-exhausted", reservedMicrousd: 0 };
      expect(skipped).toMatchObject({ status: "skipped", job });
      const skippedId = (skipped as { job: { consolidationId: string } }).job.consolidationId;
      expect(await runConsolidation(ports, scope, skippedId)).toEqual({
        state: "skipped",
      });
      expect(decider.calls).toHaveLength(0);

      const id = await openJob(ports, DAY + 10_000);
      const again = await openConsolidation(ports, { scope, simulationTime: DAY + 20_000 });
      expect([again.status, "job" in again && again.job.consolidationId]).toEqual(["existing", id]);
      expect(await openConsolidation(ports, { scope, simulationTime: 2 * DAY })).toEqual({
        status: "busy",
        runningId: id,
      });
      expect((await runConsolidation(ports, scope, id)).state).toBe("committed");
      const quiet = await openJob(ports, 2 * DAY);
      expect(quiet).not.toBe(id);
      expect(await openConsolidation(ports, { scope, simulationTime: 2 * DAY + 1 })).toMatchObject({
        status: "existing",
        job: { consolidationId: quiet, slot: 2 },
      });
      expect(
        await database.truth(
          "SELECT string_agg(state, ',' ORDER BY slot) FROM clockgrove.consolidation_jobs",
        ),
      ).toBe("skipped,committed,requested");
    } finally {
      await database.close();
    }
  });
});
