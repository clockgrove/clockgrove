import {
  AuthorizationRefusedError,
  type BranchChangesetCatalog,
  canonicalBytes,
  decodeCanonicalNode,
  encodeCanonicalNode,
  type RuntimeAuthorizationScope,
} from "@clockgrove/application";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { compileWorldChangeset, physicalWorldState, type WorldState } from "@clockgrove/domain";
import { sha256Hex } from "@clockgrove/kernel";
import { type ModelCallRecord, type ModelGateway, z } from "@clockgrove/model-gateway";
import { type PostgreSqlClient, PostgreSqlWorldOwnerReader } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { installedChangesetCatalog } from "./authoring-catalog.js";
import { AUTHORING_OUTPUT_CONTRACT } from "./authoring-output-contract.js";
import { observeGateway } from "./engine-telemetry.js";
import { modelTrace } from "./traced-model-gateway.js";

export const AUTHORING_COMPILER_VERSION = "world-changeset@1";

// The canonical-node transport preserves bigint revisions and quantities. The node is JSON text:
// it nests to any depth, and a structured-output schema can be neither recursive nor untyped.
export const AUTHORING_COMPILER_OUTPUT = z.strictObject({ changeset: z.string() });

/** What of a world's state a model may be shown. A part not named here, such as a new one, is left out. */
const SHOWN = [
  "schemaVersion",
  "tenantId",
  "worldId",
  "timelineId",
  "partitionId",
  "revision",
  "simulationTime",
  "weather",
  "spatialFrames",
  "spatialRegions",
  "anchorGraphs",
  "entities",
  "assetBindings",
  "boundaryExchanges",
  "claims",
  "commons",
  "confrontations",
  "ecology",
  "elements",
  "environment",
  "fastenings",
  "lifecycle",
  "lifts",
  "orders",
  "plots",
  "processes",
  "promises",
  "structuralRelationships",
  "structure",
  "successorPolicy",
  "surfaces",
  "trades",
  "wellbeing",
] as const satisfies readonly (keyof WorldState)[];

/**
 * The world as an author may show it to a model: not who visits it, what each of them found, what is
 * in whose hands, who plays or talks with whom, who goes after them, or who a plot, room or promise
 * names. A proposal is still validated against the world whole.
 */
export function authoringView({ visitors = [], ...state }: WorldState): WorldState {
  const world = Object.fromEntries(
    SHOWN.flatMap((part) => (state[part] === undefined ? [] : [[part, state[part]]])),
  ) as unknown as WorldState;
  const people = new Set<unknown>(
    visitors.flatMap((one) => [one.principalId, one.worldMembershipId, one.personaId]),
  );
  const unnamed = (value: unknown): unknown => {
    if (people.has(value)) return "a visitor";
    if (Array.isArray(value)) return value.map(unnamed);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, unnamed(part)]));
  };
  // Carriage includes composite witness identities that exact ID replacement cannot redact.
  const entities = world.entities.map(({ heldBy: _held, carriage: _carriage, ...thing }) => thing);
  return unnamed({ ...world, entities }) as WorldState;
}

/** Retrieve only authorized physical and installed authoring context, propose, then validate.
 * The caller owns durable evidence and changeset storage; this service performs no writes. */
export async function compileAuthoringRequest(options: {
  readonly client: PostgreSqlClient;
  readonly author: TrustedExecutionContext;
  readonly scope: RuntimeAuthorizationScope;
  readonly gateway: ModelGateway;
  readonly alias: string;
  readonly runId: string;
  readonly request: string;
  readonly commandCatalog: Pick<BranchChangesetCatalog, "commands" | "commandEffects">;
}) {
  const { author, scope, gateway } = options;
  if (
    author.tenantId !== scope.tenantId ||
    author.worldId !== scope.worldId ||
    author.timelineId !== scope.timelineId ||
    author.spaceId !== scope.spaceId ||
    !author.grants.some((grant) => grant === "runtime:world-author")
  )
    throw new AuthorizationRefusedError("compiler requires the current scoped world author");
  const reader = new PostgreSqlWorldOwnerReader(options.client);
  const installed = await reader.installedAuthoringResources(author, scope);
  const owner = await reader.hydrate(
    {
      tenantId: author.tenantId,
      principalId: author.principalId,
      privacyCeiling: {
        version: 1,
        allowedCategories: author.privacyCeiling.allowedCategories.filter(
          (category) => category === "public_scene",
        ),
      },
    },
    scope,
  );
  const world = physicalWorldState(owner.document.state);
  const catalog = installedChangesetCatalog(installed, options.commandCatalog);
  const context = {
    world: authoringView(world),
    pack: catalog.pack,
    commands: catalog.commands,
    commandEffects: catalog.commandEffects,
    resources: installed.resources
      .filter((r) => ["schemas", "archetypes", "rules", "traits"].includes(r.kind))
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        version: r.version,
        content: decodeResource(r.content, r.path),
      })),
    base: {
      timelineId: scope.timelineId,
      heads: [{ partitionId: owner.partitionId, revision: owner.revision }],
    },
  };
  const citations = [
    { kind: "physical-world", hash: sha256Hex(canonicalBytes(context.world)) },
    { kind: "installed-authoring", hash: sha256Hex(canonicalBytes(context)) },
  ];
  const system = [
    `Compiler ${AUTHORING_COMPILER_VERSION}. Propose a v1 WorldChangeset; never execute it.`,
    "Return {changeset: <canonical-node as JSON text>}, using the supplied canonical-node encoding.",
    AUTHORING_OUTPUT_CONTRACT,
    "List every assumption. Ask a question for ambiguous references or unstated choices; never guess an operation.",
    "Use only supplied authorized context. Preserve the supplied base. Compiler source authorRef must match the creator.",
    `Creator: ${author.principalId}. Context: ${JSON.stringify(encodeCanonicalNode(context))}`,
  ].join("\n");
  const records: ModelCallRecord[] = [];
  const evidence = () => ({
    compilerVersion: AUTHORING_COMPILER_VERSION,
    runId: options.runId,
    citations,
    calls: records,
  });
  // Issue #536 permits exactly one retry after schema refusal; other failures return immediately.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await observeGateway("authoring", gateway).generateObject({
      alias: options.alias,
      callId: `${options.runId}:compiler:${attempt}`,
      attribution: {
        ...modelTrace(),
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        runId: options.runId,
        principalId: author.principalId,
        actorId: null,
        audience: { kind: "world", id: scope.worldId },
      },
      system,
      messages: [{ role: "user", text: options.request }],
      schema: AUTHORING_COMPILER_OUTPUT,
    });
    records.push(result.record);
    if (result.status === "failed") {
      if (result.code === "invalid_output" && attempt === 0) continue;
      return { status: "refused" as const, code: result.code, evidence: evidence() };
    }
    let proposed: unknown;
    try {
      proposed = decodeCanonicalNode(JSON.parse(result.value.changeset));
    } catch {
      if (attempt === 0) continue;
      return { status: "refused" as const, code: "invalid_output" as const, evidence: evidence() };
    }
    const plan = compileWorldChangeset(proposed, {
      ...catalog,
      world,
      routedPartitionId: owner.partitionId,
      heads: context.base.heads,
    });
    if (
      attempt === 0 &&
      plan.status === "refused" &&
      plan.refusals.some((refusal) =>
        [
          "invalid_type",
          "unknown_field",
          "missing_field",
          "out_of_range",
          "too_many_operations",
          "too_large",
        ].includes(refusal.code),
      )
    )
      continue;
    return { status: "proposed" as const, changeset: proposed, plan, evidence: evidence() };
  }
  throw new Error("unreachable compiler attempt bound");
}
