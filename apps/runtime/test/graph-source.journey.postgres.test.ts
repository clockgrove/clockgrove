// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Text ingestion journals attributed graph extraction, contradiction evidence, operator
//   identity decisions and model-free replay.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  extractGraphProposals,
  INGESTION_STEP_RETRIES,
  type IngestionPorts,
  type IngestionWorkflowEnvelope,
  ingestionRequestId,
  ingestionSourceSha256,
  ingestionSystemAuthorization,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  rebuildWorldGraph,
  runIngestionStep,
} from "@clockgrove/application";
import { decodeGraphExtractionProposals, decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  createModelGateway,
  InMemoryModelBudget,
  ScriptedModelProvider,
} from "@clockgrove/model-gateway";
import {
  commitGraphExtraction,
  decideGraphProposal,
  ingestionArtifactStore,
  MemoryR2Bucket,
  PostgreSqlIngestionStore,
  PostgreSqlInspectorAudit,
  PostgreSqlJournalRangeSource,
  PostgreSqlWorldGraphStore,
  PostgreSqlWorldProvisioningStore,
  WebCryptoKeyring,
} from "@clockgrove/persistence";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import {
  type InstalledGraphExtractionPolicy,
  recordSourceGraphRefusal,
  runSourceGraphExtraction,
  UnrecordedGraphProviderRefusal,
} from "../src/graph-extraction.js";
import { ingestionPort } from "../src/ingestion.js";
import { unpdfExtractor } from "../src/ingestion-pdf.js";
import { testPlayerCaller } from "./trusted-context.js";
import {
  type DatabaseFixture,
  packWorld,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

import { recordWave6Observation } from "./world-owner/wave6-evidence.js";

it("ingests text, gates attributed claims, journals contradictions and replays without models", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const sql = truthOf(fixture);
    const policy: InstalledGraphExtractionPolicy = {
      type: "clockgrove.graph-extraction-policy",
      extractor: "fixture-scripted",
      extractorVersion: "1",
      claimConfidenceFloor: 8000,
      identityConfidenceFloor: 9000,
      budgetMicrousd: 100000,
      alias: {
        alias: "graph.extract",
        policyVersion: "fixture@1",
        maxInputTokens: 45000,
        maxOutputTokens: 4096,
        timeouts: { firstByteMs: 1000, idleMs: 1000, totalMs: 5000 },
        routes: [
          {
            id: "fixture-graph",
            provider: "vercel-ai-gateway",
            model: "fixture",
            credential: null,
            priceUsdPerMTok: { input: 0, output: 0 },
          },
        ],
      },
    };
    const resource = {
      id: "fixture.graph-extraction",
      path: "policies/graph-extraction.json",
      version: 1,
    };
    const bytes = encodeResource(policy);
    const base = (await testWorld("fixture/reference")).source;
    const manifest = base.manifest as { policies: readonly unknown[] };
    const packed = await packWorld({
      ...base,
      manifest: {
        ...manifest,
        policies: [
          ...manifest.policies,
          { ...resource, sha256: createHash("sha256").update(bytes).digest("hex") },
        ],
      },
      resources: { ...base.resources, [resource.path]: bytes },
    });
    if (!packed.behavior) throw new Error("fixture requires behavior");
    const world = await provisionTestWorld(
      fixture,
      { ...packed, behavior: packed.behavior },
      "graph-operator",
    );
    const scope = { ...world.partition.target, spaceId: world.partition.route.spaceId };
    await sql(
      `INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at) VALUES ('${scope.tenantId}','${scope.worldId}','${scope.timelineId}','${scope.spaceId}','graph-operator','graph-source-member','graph-persona',ARRAY['world-member'],ARRAY['runtime:world-ingest','runtime:world-operate'],'{"version":1,"allowedCategories":["public_scene","conversation"]}',statement_timestamp())`,
    );
    const text = await readFile(
      new URL("./fixtures/ingestion/graph-document.md", import.meta.url),
      "utf8",
    );
    const source = new TextEncoder().encode(text);
    const sourceHash = await ingestionSourceSha256(source);
    const requestId = await ingestionRequestId({
      principalId: decodeOpaqueId("graph-operator", "PrincipalId"),
      worldId: scope.worldId,
      sourceSha256Hex: sourceHash,
      timelineId: scope.timelineId,
      spaceId: scope.spaceId,
      targetSpaceIds: [scope.spaceId],
      clientRequestKey: "graph-document",
    });
    const envelope: IngestionWorkflowEnvelope = {
      ...scope,
      version: 1,
      requestId,
      privacyClass: "conversation",
    };
    const auth = {
      ...world.authorization,
      principalId: decodeOpaqueId("graph-operator", "PrincipalId"),
      privacyCeiling: {
        version: 1 as const,
        allowedCategories: ["public_scene", "conversation"] as const,
      },
    };
    const keyring = await WebCryptoKeyring.fromJson(
      JSON.stringify({
        version: 1,
        current: "graph-test",
        keys: { "graph-test": Buffer.alloc(32, 7).toString("base64url") },
      }),
    );
    const bucket = new MemoryR2Bucket();
    const outputs = [
      {
        span: { byteStart: 0, byteEnd: 31 },
        confidence: 9500,
        content: { kind: "claim", statement: "The snack dish is in the attic." },
      },
      {
        span: { byteStart: 32, byteEnd: 41 },
        confidence: 100,
        content: { kind: "identity-link", mention: "The mayor", targetId: "fixture.keeper" },
      },
      {
        span: { byteStart: 0, byteEnd: 30 },
        confidence: 5000,
        content: { kind: "claim", statement: "A tentative source claim." },
      },
    ];
    const decoded = await decodeGraphExtractionProposals(outputs, {
      sourceHash,
      extractor: policy.extractor,
      extractorVersion: policy.extractorVersion,
      pageByteLengths: new Map([[undefined, source.length]]),
    });
    await withClient(fixture.environment, async (client) => {
      const system = {
        ...ingestionSystemAuthorization(envelope),
        privacyCeiling: {
          version: 1 as const,
          allowedCategories: ["public_scene", "conversation"] as const,
        },
      };
      const partitions = (
        await sql(
          `SELECT string_agg(partition_id,',') FROM clockgrove.timeline_partitions WHERE world_id='${scope.worldId}'`,
        )
      )
        .split(",")
        .map((id) => ({ partitionId: decodeOpaqueId(id, "PartitionId") }));
      await rebuildWorldGraph(
        system,
        { ...scope, partitions },
        {
          events: new JournalRangeReader(
            new PostgreSqlJournalRangeSource(client, system),
            JOURNAL_EVENT_REGISTRY,
          ),
          birth: new PostgreSqlWorldProvisioningStore(client),
          decodeResource,
          store: new PostgreSqlWorldGraphStore(client),
        },
      );
    });
    await sql(`INSERT INTO clockgrove.graph_nodes
      SELECT tenant_id,world_id,timeline_id,'fixture.large-fact-'||n,'object',first_event_id,access_class,principal_id
      FROM (SELECT * FROM clockgrove.graph_nodes WHERE node_kind='object' ORDER BY node_id LIMIT 1) node
      CROSS JOIN generate_series(1,513) n`);
    await sql(`INSERT INTO clockgrove.graph_edges
      (tenant_id,world_id,timeline_id,edge_id,edge_type,from_node,to_node,source_event_id,valid_from,recorded_from,access_class,principal_id)
      SELECT tenant_id,world_id,timeline_id,'zz-graph-size-'||lpad(n::text,4,'0'),edge_type,
      'fixture.large-fact-'||n,to_node,source_event_id,valid_from,recorded_from,access_class,principal_id
      FROM (SELECT * FROM clockgrove.graph_edges WHERE edge_type='located-in' AND from_node='fixture.snack-dish' AND valid_to IS NULL LIMIT 1) fact
      CROSS JOIN generate_series(1,513) n`);
    const factsBefore = await sql(
      "SELECT coalesce(json_agg(e ORDER BY edge_id),'[]')::text FROM clockgrove.graph_edges e WHERE edge_type IN ('located-in','parent-of','member-of')",
    );
    // The authored source deliberately puts the same dish in the attic. Pin the comparison
    // to the dish's real placement in this world, even as other graph facts are paged.
    const knownLocation = JSON.parse(
      await sql(
        "SELECT jsonb_build_object('place',to_node,'eventId',source_event_id) FROM clockgrove.graph_edges WHERE edge_type='located-in' AND from_node='fixture.snack-dish' AND valid_to IS NULL",
      ),
    );
    expect(knownLocation.place).toBe("fixture.neighborhood");
    const evidence = knownLocation.eventId;
    const extractionProvider = new ScriptedModelProvider({
      "fixture-graph": [
        { kind: "reply", chunks: [JSON.stringify(outputs)], inputTokens: 10, outputTokens: 10 },
      ],
    });
    const compared: string[] = [];
    const calls: unknown[] = [];
    const provider = {
      calls,
      stream(call: import("@clockgrove/model-gateway").RouteCall) {
        calls.push(call);
        if (call.system.startsWith("Extract attributed")) return extractionProvider.stream(call);
        const input = JSON.parse(call.messages[0]!.text);
        compared.push(...input.facts.map((fact: { id: string }) => fact.id));
        const lastPage = input.facts.some(
          (fact: { id: string }) => fact.id === "zz-graph-size-0513",
        );
        return new ScriptedModelProvider({
          "fixture-graph": [
            {
              kind: "reply",
              chunks: [
                JSON.stringify(
                  lastPage
                    ? [{ proposalId: decoded[0]!.proposalId, evidenceEventId: evidence }]
                    : [],
                ),
              ],
              inputTokens: 10,
              outputTokens: 10,
            },
          ],
        }).stream(call);
      },
    };
    // The submitting principal, not the world's system authority, names each call (issue 270).
    const safetyIdentifier = (attribution: { readonly principalId?: string }) =>
      attribution.principalId === undefined ? undefined : `sid:${attribution.principalId}`;
    const gateway = createModelGateway({
      aliases: [policy.alias],
      adapters: { "vercel-ai-gateway": provider },
      budget: new InMemoryModelBudget(() => 100000),
      accounting: { record: () => undefined },
      safetyIdentifier,
    });
    const refusals: unknown[] = [];
    const refusing = createModelGateway({
      aliases: [policy.alias],
      adapters: {
        "vercel-ai-gateway": {
          stream(call: import("@clockgrove/model-gateway").RouteCall) {
            refusals.push(call);
            return new ScriptedModelProvider({
              "fixture-graph": [
                {
                  kind: "reply",
                  chunks: [],
                  inputTokens: 1,
                  outputTokens: 0,
                  finishReason: "content-filter",
                },
              ],
            }).stream(call);
          },
        },
      },
      budget: new InMemoryModelBudget(() => 100000),
      accounting: { record: () => undefined },
      safetyIdentifier,
    });
    // Extraction answers, then the provider refuses the contradiction assessment (issue 270).
    const contradictionCalls: unknown[] = [];
    const extractionCalls: unknown[] = [];
    const refusingContradictions = createModelGateway({
      aliases: [policy.alias],
      adapters: {
        "vercel-ai-gateway": {
          stream(call: import("@clockgrove/model-gateway").RouteCall) {
            const extraction = call.system.startsWith("Extract attributed");
            (extraction ? extractionCalls : contradictionCalls).push(call);
            return new ScriptedModelProvider({
              "fixture-graph": [
                extraction
                  ? {
                      kind: "reply",
                      chunks: [JSON.stringify(outputs)],
                      inputTokens: 10,
                      outputTokens: 10,
                    }
                  : {
                      kind: "reply",
                      chunks: [],
                      inputTokens: 1,
                      outputTokens: 0,
                      finishReason: "content-filter",
                    },
              ],
            }).stream(call);
          },
        },
      },
      budget: new InMemoryModelBudget(() => 100000),
      accounting: { record: () => undefined },
      safetyIdentifier,
    });
    let enabled = false;
    const disabled = createModelGateway({
      aliases: [{ ...policy.alias, routes: [] }],
      adapters: {},
      budget: new InMemoryModelBudget(() => 0),
      accounting: { record: () => undefined },
    });
    await withClient(fixture.environment, async (client) => {
      const store = new PostgreSqlIngestionStore(client);
      await store.request(auth, {
        ...scope,
        requestId,
        targetSpaceIds: [scope.spaceId],
        principalId: auth.principalId,
        sourceSha256: sourceHash,
        mediaType: "text/plain",
        byteLength: source.length,
        privacyClass: "conversation",
        authorityMode: "unverified-artifact",
        retention: "durable",
        refresh: "none",
        clientRequestKey: "graph-document",
        source,
        correlationId: requestId,
        membershipId: "graph-source-member",
        personaId: "graph-persona",
      });
      const ports: IngestionPorts = {
        store,
        artifacts: ingestionArtifactStore(client, { keyring, bucket, eraser: bucket }),
        pdf: unpdfExtractor,
        graphExtraction: (record, pages) =>
          runSourceGraphExtraction(client, record, pages, undefined, enabled ? gateway : disabled),
        enqueueIndex: async (messages) => {
          for (const message of messages)
            await store.indexChunk(
              ingestionSystemAuthorization(envelope),
              envelope,
              message.payload,
            );
        },
      };
      for (let i = 0; i < 12; i++) {
        if ((await runIngestionStep(envelope, ports)).disposition === "done") break;
      }
      expect((await store.read(auth, envelope))?.state).toBe("available");
      expect(await sql("SELECT count(*) FROM clockgrove.graph_proposals")).toBe("0");
      // A provider refusing the extraction opens a `provider_block` case against the submitting
      // principal and the source, records nothing and asks no other route (issue 270).
      await runSourceGraphExtraction(
        client,
        (await store.read(auth, envelope))!,
        [{ text }],
        undefined,
        refusing,
      );
      expect(refusals).toHaveLength(1);
      // The refusal is durable: a restarted Workflow resuming the request asks no provider again.
      await runSourceGraphExtraction(
        client,
        (await store.read(auth, envelope))!,
        [{ text }],
        undefined,
        refusing,
      );
      expect(refusals).toHaveLength(1);
      expect(await sql("SELECT count(*) FROM clockgrove.graph_provider_refusals")).toBe("1");
      expect(await sql("SELECT count(*) FROM clockgrove.graph_proposals")).toBe("0");
      expect(
        await sql(
          "SELECT string_agg(kind||' '||principal_id||' '||request_id||' '||(session_id IS NULL)::text||' '||evidence::text,',') FROM clockgrove.moderation_cases",
        ),
      ).toBe(
        `provider_block ${auth.principalId} ${requestId} true {"categories": [], "confidenceBp": null, "probingCount": null, "policyVersion": "${policy.alias.policyVersion}"}`,
      );
      // The refusal's marker and case commit together. When the case cannot be written, neither
      // stands and the model step ends with the unrecorded refusal; the Workflow's own recording
      // step then writes both, and the provider is never asked again (issue 270).
      await sql("DELETE FROM clockgrove.moderation_cases");
      await sql("DELETE FROM clockgrove.graph_provider_refusals");
      const failingCases = new Proxy(client, {
        get(target, property, receiver) {
          if (property !== "query") return Reflect.get(target, property, receiver);
          return (text: string, values?: unknown[]) =>
            text.includes("open_ingestion_provider_block_case")
              ? Promise.reject(new Error("case write failed"))
              : target.query(text, values);
        },
      });
      const unrecorded = await runSourceGraphExtraction(
        failingCases,
        (await store.read(auth, envelope))!,
        [{ text }],
        undefined,
        refusing,
      ).catch((error: unknown) => error);
      expect(unrecorded).toBeInstanceOf(UnrecordedGraphProviderRefusal);
      expect(refusals).toHaveLength(2);
      expect(await sql("SELECT count(*) FROM clockgrove.graph_provider_refusals")).toBe("0");
      expect(await sql("SELECT count(*) FROM clockgrove.moderation_cases")).toBe("0");
      await recordSourceGraphRefusal(
        client,
        (await store.read(auth, envelope))!,
        (unrecorded as UnrecordedGraphProviderRefusal).policyVersion,
      );
      await runSourceGraphExtraction(
        client,
        (await store.read(auth, envelope))!,
        [{ text }],
        undefined,
        refusing,
      );
      expect(refusals).toHaveLength(2);
      expect(await sql("SELECT count(*) FROM clockgrove.graph_provider_refusals")).toBe("1");
      expect(
        await sql("SELECT string_agg(kind||' '||request_id,',') FROM clockgrove.moderation_cases"),
      ).toBe(`provider_block ${requestId}`);
      // A refused contradiction assessment is terminal: the extraction step ends without error, so
      // the Workflow step's retries never ask the provider again, and the source keeps one case.
      // The same source stands in for a fresh one: its refusal and case are cleared.
      await sql("DELETE FROM clockgrove.moderation_cases");
      await sql("DELETE FROM clockgrove.graph_provider_refusals");
      for (let attempt = 0; attempt <= INGESTION_STEP_RETRIES; attempt += 1) {
        try {
          await runSourceGraphExtraction(
            client,
            (await store.read(auth, envelope))!,
            [{ text }],
            undefined,
            refusingContradictions,
          );
          break;
        } catch {
          // A thrown step is retried by Workflows, up to the ingestion step's retry limit.
        }
      }
      // A restarted Workflow resuming the refused request makes no further model request either.
      await runSourceGraphExtraction(
        client,
        (await store.read(auth, envelope))!,
        [{ text }],
        undefined,
        refusingContradictions,
      );
      expect(extractionCalls).toHaveLength(1);
      expect(contradictionCalls).toHaveLength(1);
      expect(await sql("SELECT count(*) FROM clockgrove.graph_proposals")).toBe("0");
      expect(
        await sql(
          "SELECT string_agg(kind||' '||principal_id||' '||request_id,',') FROM clockgrove.moderation_cases",
        ),
      ).toBe(`provider_block ${auth.principalId} ${requestId}`);
      expect(
        await sql(
          `SELECT content FROM clockgrove.ingestion_chunks WHERE request_id='${requestId}'`,
        ),
      ).toBe(text);
      // Accounting runs before the gateway returns the refusal. Only database work can retry.
      for (const phase of ["extraction", "contradictions"]) {
        await sql("DELETE FROM clockgrove.moderation_cases");
        await sql("DELETE FROM clockgrove.graph_provider_refusals");
        const provider = new ScriptedModelProvider({
          "fixture-graph": [
            ...(phase === "contradictions"
              ? [
                  {
                    kind: "reply" as const,
                    chunks: [JSON.stringify(outputs)],
                    inputTokens: 10,
                    outputTokens: 10,
                  },
                ]
              : []),
            {
              kind: "reply",
              chunks: [],
              inputTokens: 1,
              outputTokens: 0,
              finishReason: "content-filter",
            },
          ],
        });
        const failingAccounting = new Proxy(client, {
          get(target, property, receiver) {
            if (property !== "query") return Reflect.get(target, property, receiver);
            return (query: string, values?: unknown[]) =>
              query.includes("INSERT INTO clockgrove.feature_model_calls") &&
              values?.some(
                (value) => typeof value === "string" && value.includes('"outcome":"refused"'),
              )
                ? Promise.reject(new Error("accounting unavailable"))
                : target.query(query, values);
          },
        });
        const record = (await store.read(auth, envelope))!;
        const refusal = await runSourceGraphExtraction(
          failingAccounting,
          record,
          [{ text }],
          undefined,
          undefined,
          undefined,
          provider,
        ).catch((error: unknown) => error);
        if (!(refusal instanceof UnrecordedGraphProviderRefusal)) throw refusal;
        expect(refusal.pending).toBeDefined();
        expect(JSON.stringify(refusal.pending)).not.toContain(text);
        expect(await sql("SELECT count(*) FROM clockgrove.graph_provider_refusals")).toBe("1");
        expect(await sql("SELECT kind FROM clockgrove.moderation_cases")).toBe("provider_block");
        await runSourceGraphExtraction(
          client,
          record,
          [{ text }],
          undefined,
          undefined,
          undefined,
          provider,
        );
        expect(provider.calls).toHaveLength(phase === "extraction" ? 1 : 2);
        for (let replay = 0; replay < 2; replay++)
          await recordSourceGraphRefusal(client, record, refusal.policyVersion, refusal.pending);
        expect(
          await sql(`SELECT count(*) FROM clockgrove.feature_model_calls
          WHERE call_id LIKE 'graph-${phase}:${requestId}%' AND evidence->'attempts'->0->>'outcome'='refused'`),
        ).toBe("1");
      }
      // The answering journey below reuses the same source, so its refusal is cleared first.
      await sql("DELETE FROM clockgrove.graph_provider_refusals");
      enabled = true;
      const repeat = ingestionPort({
        withStore: async (operation) => operation(store),
        withAudit: async (operation) => operation(new PostgreSqlInspectorAudit(client)),
        startWorkflow: async (retry) => {
          await runIngestionStep(retry, ports);
        },
      });
      const context = constructTrustedExecutionContext({
        ...testPlayerCaller,
        version: 1,
        ...scope,
        principalId: auth.principalId,
        worldMembershipId: "graph-source-member",
        personaId: "graph-persona",
        roles: [],
        grants: ["runtime:world-ingest"],
        privacyCeiling: auth.privacyCeiling,
        correlationId: requestId,
        requestId,
        codeVersion: "test",
        protocolVersion: 1,
      });
      const repeatInput = {
        scope,
        targetSpaceIds: [scope.spaceId],
        source,
        mediaType: "text/plain" as const,
        privacyClass: "conversation" as const,
        authorityMode: "unverified-artifact" as const,
        retention: "durable" as const,
        refresh: "none" as const,
        clientRequestKey: "graph-document",
      };
      await repeat.inspect(repeatInput, context);
      const completedCalls = provider.calls.length;
      await repeat.inspect(repeatInput, context);
      expect(provider.calls.length).toBe(completedCalls);
      expect(compared.filter((id) => id.startsWith("zz-graph-size-"))).toHaveLength(513);
      expect(new Set(compared).size).toBe(compared.length);
      expect(provider.calls.length).toBeGreaterThan(3);
      for (const call of [...provider.calls, ...refusals])
        expect((call as { safetyIdentifier?: string }).safetyIdentifier).toBe(
          `sid:${auth.principalId}`,
        );
      expect(await sql("SELECT count(*) FROM clockgrove.graph_proposals")).toBe("3");
      expect(await sql("SELECT statement FROM clockgrove.graph_claims")).toBe(
        "The snack dish is in the attic.",
      );
      expect(
        await sql("SELECT count(*) FROM clockgrove.graph_edges WHERE edge_type='contradicts'"),
      ).toBe("1");
      expect(
        await sql(
          "SELECT coalesce(json_agg(e ORDER BY edge_id),'[]')::text FROM clockgrove.graph_edges e WHERE edge_type IN ('located-in','parent-of','member-of')",
        ),
      ).toBe(factsBefore);
      const deception = JSON.parse(
        await sql(
          "SELECT jsonb_build_object('claimEventId',source_event_id,'contradictionEventId',contradicted_event_id) FROM clockgrove.graph_claims WHERE statement='The snack dish is in the attic.'",
        ),
      );
      expect(deception.contradictionEventId).toBe(evidence);
      expect(deception.claimEventId).not.toBe(deception.contradictionEventId);
      await recordWave6Observation("epistemicProvenance", {
        file: "apps/runtime/test/graph-source.journey.postgres.test.ts",
        fullName:
          "ingests text, gates attributed claims, journals contradictions and replays without models",
        evidence: { deception },
      });
      expect(await sql("SELECT count(*) FROM clockgrove.graph_proposal_decisions")).toBe("0");
      expect(
        await sql(
          "SELECT byte_start||'|'||byte_end||'|'||extractor||'|'||extractor_version||'|'||confidence FROM clockgrove.graph_proposals WHERE confidence=9500",
        ),
      ).toBe("0|31|fixture-scripted|1|9500");
      expect(
        await sql("SELECT proposal_id FROM clockgrove.graph_proposals WHERE confidence=9500"),
      ).toBe(decoded[0]!.proposalId);
      const proposalScope = { ...scope, sourceId: requestId, accessClass: "conversation" };
      expect(
        await decideGraphProposal(client, auth, proposalScope, decoded[1]!.proposalId, "accept"),
      ).toBe("accept");
      expect(await sql("SELECT principal_id FROM clockgrove.graph_proposal_decisions")).toBe(
        "graph-operator",
      );
      const recorded = JSON.parse(
        await sql(
          "SELECT payload::text FROM clockgrove.events WHERE event_type='GraphExtractionRecorded'",
        ),
      );
      const route = JSON.parse(
        await sql(
          "SELECT json_build_object('partitionId',partition_id,'streamId',stream_id,'simulationTime',simulation_time::text)::text FROM clockgrove.events WHERE event_type='GraphExtractionRecorded'",
        ),
      );
      const replay = await extractGraphProposals(
        { sourceHash, pages: [{ text }] },
        { ...policy, claimConfidenceFloor: 0 },
        {
          recorded: async () => recorded,
          propose: async () => {
            throw new Error("replay called a model");
          },
          commit: async () => {
            throw new Error("replay recalculated policy");
          },
        },
      );
      await commitGraphExtraction(
        client,
        {
          ...scope,
          ...route,
          simulationTime: BigInt(route.simulationTime),
          privacyClass: "conversation",
          sourceId: requestId,
          authorization: {
            ...ingestionSystemAuthorization(envelope),
            privacyCeiling: { version: 1, allowedCategories: ["conversation", "public_scene"] },
          },
        },
        replay,
      );
      expect(await sql("SELECT count(*) FROM clockgrove.graph_claims")).toBe("1");
      expect(recorded.acceptedClaimIds).toEqual([decoded[0]!.proposalId]);
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.events WHERE event_type='GraphExtractionRecorded'",
        ),
      ).toBe("1");
    });
  });
}, 60000);
