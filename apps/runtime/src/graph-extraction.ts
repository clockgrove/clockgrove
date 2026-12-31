import type { GraphExtractionInput } from "@clockgrove/application";
import {
  inputTokenBound,
  type ModelAttribution,
  type ModelGateway,
  z,
} from "@clockgrove/model-gateway";
import { engineGateway } from "./engine-telemetry.js";
import { admittedGateway, type ObjectGateway } from "./space-spend.js";
import { featureCallId, modelTrace } from "./traced-model-gateway.js";

export const GRAPH_EXTRACTION_OUTPUT = z
  .array(
    z
      .object({
        span: z
          .object({
            page: z.number().int().positive().optional(),
            byteStart: z.number().int().nonnegative(),
            byteEnd: z.number().int().positive(),
          })
          .strict(),
        confidence: z.number().int().min(0).max(10000),
        // A union, not a discriminated one: that renders as `oneOf`, which structured outputs refuse.
        content: z.union([
          z.object({ kind: z.literal("claim"), statement: z.string() }).strict(),
          z
            .object({
              kind: z.literal("identity-link"),
              mention: z.string(),
              targetId: z.string(),
            })
            .strict(),
        ]),
      })
      .strict(),
  )
  .max(GRAPH_MAX_SOURCE_PROPOSALS);

export const GRAPH_CONTRADICTION_OUTPUT = z
  .array(z.object({ proposalId: z.string(), evidenceEventId: z.string() }).strict())
  .max(GRAPH_MAX_SOURCE_PROPOSALS);

/** Provider-neutral structured gateway adapter; source attribution is added by the application decoder. */
export function graphExtractionRoute(options: {
  readonly gateway: ObjectGateway;
  readonly alias: string;
  readonly attribution: ModelAttribution;
  readonly callId: string;
  /** The provider refused the call (issue 270): it opens a case and is never routed around. */
  readonly refused?: () => Promise<void>;
}): (input: GraphExtractionInput) => Promise<unknown | undefined> {
  return async (input) => {
    if (options.gateway.inspect(options.alias).routes.length === 0) return undefined;
    const result = await options.gateway.generateObject({
      alias: options.alias,
      callId: featureCallId(options.callId),
      attribution: { ...options.attribution, ...modelTrace() },
      system:
        "Extract attributed claims and identity mentions from the supplied text. Return proposals with page-local UTF-8 byte spans and confidence in basis points. Claims describe what this source asserts, including false assertions. Never supply source attribution or extractor metadata.",
      messages: [{ role: "user", text: JSON.stringify(input.pages) }],
      schema: GRAPH_EXTRACTION_OUTPUT,
    });
    if (result.status === "failed" && result.code === "refused") await options.refused?.();
    return result.status === "completed" ? result.value : undefined;
  };
}

import {
  extractGraphProposals,
  type GraphExtractionPolicy,
  type GraphExtractionRecord,
  type GraphExtractionScope,
  type IngestionPorts,
  type IngestionRequestRecord,
  ingestionSystemAuthorization,
  MODERATION_POLICY_VERSION,
} from "@clockgrove/application";
import { decodeOpaqueId, GRAPH_MAX_SOURCE_PROPOSALS } from "@clockgrove/contracts";
import {
  AiSdkRouteAdapter,
  aliasesThroughGateway,
  InMemoryModelBudget,
  MODEL_GATEWAYS,
  type ModelAliasDefinition,
  type ModelGatewayName,
  type RouteAdapter,
} from "@clockgrove/model-gateway";
import {
  commitGraphExtraction,
  ensureWorldGraph,
  type PostgreSqlClient,
  PostgreSqlWorldOwnerReader,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { now } from "./clock.js";
import {
  appendFeatureCall,
  type FeatureCallEntry,
  type FeatureConnection,
  featureAccounting,
  PendingGraphRefusalAccounting,
} from "./model-accounting.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";

export interface InstalledGraphExtractionPolicy extends GraphExtractionPolicy {
  readonly type: "clockgrove.graph-extraction-policy";
  readonly alias: ModelAliasDefinition;
  readonly budgetMicrousd: number;
}

/** Compose the pack's route and budget for both extraction and contradiction checks. */
export function graphExtractionGateway(
  connect: FeatureConnection,
  scope: Pick<GraphExtractionScope, "tenantId" | "worldId" | "timelineId" | "spaceId">,
  policy: Pick<InstalledGraphExtractionPolicy, "alias" | "budgetMicrousd">,
  credential?: string,
  signingSecret?: string,
  adapter?: RouteAdapter,
  modelGateway: ModelGatewayName = "vercel",
): ModelGateway {
  const { provider, credential: reference } = MODEL_GATEWAYS[modelGateway];
  return engineGateway("graph-extraction", {
    aliases: aliasesThroughGateway([policy.alias], modelGateway),
    adapters: {
      [provider]:
        adapter ?? new AiSdkRouteAdapter((asked) => (asked === reference ? credential : undefined)),
    },
    budget: new InMemoryModelBudget(() => policy.budgetMicrousd),
    accounting: featureAccounting(connect, scope, "graph-extraction"),
    safetyIdentifier: modelSafetyIdentifier(signingSecret),
    now,
  });
}

/** The pack opts in; missing policy or unavailable model routes never suppress lexical indexing. */
export async function runSourceGraphExtraction(
  client: PostgreSqlClient,
  record: IngestionRequestRecord,
  pages: GraphExtractionInput["pages"] | (() => Promise<GraphExtractionInput["pages"]>),
  credential?: string,
  gatewayOverride?: ModelGateway,
  signingSecret?: string,
  adapter?: RouteAdapter,
  modelGateway: ModelGatewayName = "vercel",
  usageSecret?: string,
): Promise<void> {
  const authorization = graphAuthorization(record);
  const installed = await new PostgreSqlWorldOwnerReader(client).installedResources(
    authorization,
    record,
    "policies",
  );
  const resource = installed.resources
    .map(({ content, path }) => decodeResource(content, path))
    .find(
      (value) =>
        typeof value === "object" &&
        value !== null &&
        "type" in value &&
        value.type === "clockgrove.graph-extraction-policy",
    );
  if (resource === undefined) return;
  const policy = graphExtractionPolicy(resource);
  const rows = await withClientTransaction(client, { authorization }, async () => {
    const recorded = await client.query(
      "SELECT payload FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND event_type='GraphExtractionRecorded' AND payload->>'sourceId'=$4 ORDER BY journal_position LIMIT 1",
      [record.tenantId, record.worldId, record.timelineId, record.requestId],
    );
    const route = await client.query(
      "SELECT stream.partition_id,stream.stream_id,state.simulation_time FROM clockgrove.streams stream JOIN clockgrove.partition_states state USING (tenant_id,world_id,timeline_id,partition_id,space_id) WHERE stream.tenant_id=$1 AND stream.world_id=$2 AND stream.timeline_id=$3 AND stream.space_id=$4 ORDER BY stream.stream_id LIMIT 1",
      [record.tenantId, record.worldId, record.timelineId, record.spaceId],
    );
    // A request a provider refused once is never sent to a provider again (issue 270).
    const refusal = await client.query(
      "SELECT clockgrove.graph_provider_refusal($1,$2,false) AS refused",
      [record.tenantId, record.requestId],
    );
    return {
      refused: (refusal.rows[0] as { refused: boolean }).refused,
      recorded: recorded.rows[0] as { payload: GraphExtractionRecord } | undefined,
      route: route.rows[0] as
        | { partition_id: string; stream_id: string; simulation_time: string }
        | undefined,
    };
  });
  if (rows.recorded !== undefined || rows.refused) return;
  if (rows.route === undefined) return;
  const scope: GraphExtractionScope = {
    ...record,
    authorization,
    sourceId: record.requestId,
    partitionId: decodeOpaqueId(rows.route.partition_id, "PartitionId"),
    streamId: decodeOpaqueId(rows.route.stream_id, "StreamId"),
    simulationTime: BigInt(rows.route.simulation_time),
  };
  const connect: FeatureConnection = (operation) => operation(client);
  const gateway = admittedGateway(
    gatewayOverride ??
      graphExtractionGateway(
        connect,
        scope,
        policy,
        credential,
        signingSecret,
        adapter,
        modelGateway,
      ),
    { connect, scope: record, source: "background", usageSecret },
  );
  // A provider refusal is terminal (issue 270): its marker and its `provider_block` case, against
  // the submitting principal, commit together, so no retry or restarted Workflow asks a provider
  // again and no marker stands without its case. If that write fails, the refusal leaves this step
  // as `UnrecordedGraphProviderRefusal`, which the Workflow records in a step of its own, so only
  // the database work is retried. A pack's policy version that is not a bounded identifier is
  // stored as null.
  const policyVersion = MODERATION_POLICY_VERSION.test(policy.alias.policyVersion)
    ? policy.alias.policyVersion
    : null;
  const refused = async (pending?: FeatureCallEntry) => {
    try {
      await recordSourceGraphRefusal(client, record, policyVersion);
    } catch {
      console.warn(
        JSON.stringify({
          event: "moderation-case-failed",
          code: "provider-block-case-open-failed",
        }),
      );
      throw new UnrecordedGraphProviderRefusal(policyVersion, pending);
    }
    if (pending) throw new UnrecordedGraphProviderRefusal(policyVersion, pending);
  };
  try {
    await extractGraphProposals(
      {
        sourceHash: record.sourceSha256,
        pages: typeof pages === "function" ? await pages() : pages,
      },
      policy,
      {
        recorded: async () => undefined,
        propose: graphExtractionRoute({
          gateway,
          alias: policy.alias.alias,
          callId: `graph-extraction:${record.requestId}`,
          // The submitting principal caused the call: its safety identifier goes to the vendor,
          // while database work keeps the world's system authority.
          attribution: {
            tenantId: record.tenantId,
            worldId: record.worldId,
            actorId: null,
            audience: { kind: "space", id: record.spaceId },
            principalId: record.principalId,
          },
          refused,
        }),
        contradictions: (proposals) =>
          graphContradictions(
            client,
            scope,
            gateway,
            policy,
            proposals,
            record.principalId,
            refused,
          ),
        commit: (output) => commitGraphExtraction(client, scope, output),
      },
    );
  } catch (error) {
    // A provider refusal is terminal (issue 270): once its case is opened the step ends without
    // error, so the Workflow step's retries never ask the provider again for this content.
    if (error instanceof PendingGraphRefusalAccounting) return refused(error.entry);
    if (error instanceof GraphProviderRefusal) return;
    throw error;
  }
}

export function graphExtractionPolicy(value: unknown): InstalledGraphExtractionPolicy {
  const floor = z.number().int().min(0).max(10000);
  return z
    .object({
      type: z.literal("clockgrove.graph-extraction-policy"),
      extractor: z.string().min(1),
      extractorVersion: z.string().min(1),
      claimConfidenceFloor: floor,
      identityConfidenceFloor: floor,
      budgetMicrousd: z.number().int().nonnegative(),
      alias: z.object({
        alias: z.string(),
        policyVersion: z.string(),
        maxInputTokens: z.number().int().positive(),
        maxOutputTokens: z.number().int().positive(),
        timeouts: z.object({
          firstByteMs: z.number().positive(),
          idleMs: z.number().positive(),
          totalMs: z.number().positive(),
        }),
        routes: z
          .array(
            z.object({
              id: z.string(),
              provider: z.enum(["vercel-ai-gateway", "openrouter"]),
              model: z.string(),
              credential: z.string().nullable(),
              priceUsdPerMTok: z.object({
                input: z.number().nonnegative(),
                output: z.number().nonnegative(),
              }),
            }),
          )
          .max(8),
      }),
    })
    .strict()
    .parse(value);
}

async function graphContradictions(
  client: PostgreSqlClient,
  scope: GraphExtractionScope,
  gateway: ObjectGateway,
  policy: InstalledGraphExtractionPolicy,
  proposals: readonly import("@clockgrove/contracts").GraphExtractionProposal[],
  submitter: string,
  refused: () => Promise<void>,
): Promise<NonNullable<GraphExtractionRecord["contradictions"]>> {
  if (proposals.every((p) => p.content.kind !== "claim")) return [];
  await withClientTransaction(client, { authorization: scope.authorization }, () =>
    ensureWorldGraph(client, scope),
  );
  const contradictions: NonNullable<GraphExtractionRecord["contradictions"]>[number][] = [];
  const seen = new Set<string>();
  let cursor = "";
  for (;;) {
    const facts = await withClientTransaction(
      client,
      { authorization: scope.authorization },
      async () => {
        const result = await client.query(
          `SELECT edge.edge_id AS id,edge.from_node AS subject,edge.edge_type AS predicate,edge.to_node AS object,edge.source_event_id AS evidence
      FROM clockgrove.graph_edges edge WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
      AND edge.edge_type IN ('located-in','parent-of','member-of') AND edge.valid_to IS NULL
      AND (edge.access_class='public_scene' OR edge.access_class=$4)
      AND EXISTS (SELECT 1 FROM clockgrove.events evidence WHERE evidence.tenant_id=edge.tenant_id AND evidence.event_id=edge.source_event_id AND (evidence.privacy_class='public_scene' OR evidence.space_id=$5))
      AND edge.edge_id > $6 ORDER BY edge.edge_id LIMIT 512`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.privacyClass,
            scope.spaceId,
            cursor,
          ],
        );
        return result.rows as readonly {
          id: string;
          subject: string;
          predicate: string;
          object: string;
          evidence: string;
        }[];
      },
    );
    if (facts.length === 0) return contradictions;
    const schema = GRAPH_CONTRADICTION_OUTPUT;
    const jsonSchema = z.toJSONSchema(schema);
    const system =
      "Identify source claims that contradict the supplied canonical world facts. Return only proposal IDs and evidence IDs from the supplied lists. An absent or uncertain relationship is not a contradiction.";
    const assess = async (
      claims: typeof proposals,
      candidates: typeof facts,
      batch: string,
    ): Promise<void> => {
      const messages = [
        { role: "user" as const, text: JSON.stringify({ proposals: claims, facts: candidates }) },
      ];
      if (inputTokenBound({ system, messages }, jsonSchema) > policy.alias.maxInputTokens) {
        if (candidates.length > 1) {
          const middle = Math.ceil(candidates.length / 2);
          await assess(claims, candidates.slice(0, middle), `${batch}:0`);
          await assess(claims, candidates.slice(middle), `${batch}:1`);
        } else if (claims.length > 1) {
          const middle = Math.ceil(claims.length / 2);
          await assess(claims.slice(0, middle), candidates, `${batch}:0`);
          await assess(claims.slice(middle), candidates, `${batch}:1`);
        } else throw new Error("graph contradiction input exceeds model context");
        return;
      }
      const outcome = await gateway.generateObject({
        alias: policy.alias.alias,
        callId: featureCallId(`graph-contradictions:${scope.sourceId}:${cursor}:${batch}`),
        attribution: {
          ...modelTrace(),
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          actorId: null,
          audience: { kind: "space", id: scope.spaceId },
          principalId: submitter,
        },
        system,
        messages,
        schema,
      });
      if (outcome.status === "failed" && outcome.code === "refused") {
        await refused();
        throw new GraphProviderRefusal();
      }
      if (outcome.status !== "completed")
        throw new Error("graph contradiction assessment unavailable");
      contradictions.push(
        ...outcome.value.filter((item) => {
          if (
            seen.has(item.proposalId) ||
            !claims.some((p) => p.proposalId === item.proposalId && p.content.kind === "claim") ||
            !candidates.some((f) => f.evidence === item.evidenceEventId)
          )
            return false;
          seen.add(item.proposalId);
          return true;
        }),
      );
    };
    await assess(
      proposals.filter((p) => p.content.kind === "claim"),
      facts,
      "page",
    );
    if (facts.length < 512) return contradictions;
    cursor = facts[facts.length - 1]!.id;
  }
}

/** A provider refused a graph call: the source's extraction ends here, never retried or rerouted. */
class GraphProviderRefusal extends Error {
  constructor() {
    super("graph extraction refused by the provider");
  }
}

/**
 * A provider refused a source's graph call, but its case or accounting is still pending. The
 * Workflow ends the model step with this outcome and records it in a retried step of its own.
 */
export class UnrecordedGraphProviderRefusal extends Error {
  constructor(
    readonly policyVersion: string | null,
    readonly pending?: FeatureCallEntry,
  ) {
    super("graph provider refusal not yet recorded");
    this.name = "UnrecordedGraphProviderRefusal";
  }
}

/** The recording step can also finish a failed operator accounting write. */
export interface RuntimeIngestionPorts extends IngestionPorts {
  readonly graphRefusal?: (
    record: IngestionRequestRecord,
    policyVersion: string | null,
    pending?: FeatureCallEntry,
  ) => Promise<void>;
}

/**
 * Records a source's terminal provider refusal and opens its `provider_block` case against the
 * submitting principal in one transaction; both are idempotent, so a retry repeats only this.
 */
export async function recordSourceGraphRefusal(
  client: PostgreSqlClient,
  record: IngestionRequestRecord,
  policyVersion: string | null,
  pending?: FeatureCallEntry,
): Promise<void> {
  await withClientTransaction(client, { authorization: graphAuthorization(record) }, async () => {
    await client.query("SELECT clockgrove.graph_provider_refusal($1,$2,true)", [
      record.tenantId,
      record.requestId,
    ]);
    await client.query("SELECT clockgrove.open_ingestion_provider_block_case($1,$2,$3)", [
      record.tenantId,
      record.requestId,
      policyVersion,
    ]);
  });
  if (pending) await appendFeatureCall((operation) => operation(client), record, pending);
}

/** The world's ingestion system authority, admitted to the public scene it extracts into. */
function graphAuthorization(record: IngestionRequestRecord) {
  const system = ingestionSystemAuthorization({ ...record, version: 1 });
  return {
    ...system,
    privacyCeiling: {
      version: 1 as const,
      allowedCategories: [
        ...new Set([...system.privacyCeiling.allowedCategories, "public_scene" as const]),
      ],
    },
  };
}
