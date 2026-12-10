import {
  AuthorizationRefusedError,
  canonicalBytes,
  decodeCanonicalNode,
  encodeCanonicalNode,
  type RuntimeAuthorizationScope,
} from "@clockgrove/application";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { compileWorldChangeset } from "@clockgrove/domain";
import { sha256Hex } from "@clockgrove/kernel";
import { type ModelCallRecord, type ModelGateway, z } from "@clockgrove/model-gateway";
import { type PostgreSqlClient, PostgreSqlWorldOwnerReader } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { installedChangesetCatalog } from "./authoring-catalog.js";

export const AUTHORING_COMPILER_VERSION = "world-changeset@1";

// The existing native authoring transport preserves bigint revisions and quantities.
const outputSchema = z.strictObject({ changeset: z.array(z.unknown()) });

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
  const owner = await reader.hydrate(author, scope);
  const world = owner.document.state;
  const catalog = installedChangesetCatalog(installed, { commands: [], commandEffects: [] });
  const context = {
    world,
    pack: catalog.pack,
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
    { kind: "physical-world", hash: sha256Hex(canonicalBytes(world)) },
    { kind: "installed-authoring", hash: sha256Hex(canonicalBytes(context)) },
  ];
  const system = [
    `Compiler ${AUTHORING_COMPILER_VERSION}. Propose a v1 WorldChangeset; never execute it.`,
    "Return {changeset: <canonical-node>}, using the supplied canonical-node encoding.",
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
    const result = await gateway.generateObject({
      alias: options.alias,
      callId: `${options.runId}:compiler:${attempt}`,
      attribution: {
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        runId: options.runId,
        principalId: author.principalId,
        actorId: null,
        audience: { kind: "world", id: scope.worldId },
      },
      system,
      messages: [{ role: "user", text: options.request }],
      schema: outputSchema,
    });
    records.push(result.record);
    if (result.status === "failed") {
      if (result.code === "invalid_output" && attempt === 0) continue;
      return { status: "refused" as const, code: result.code, evidence: evidence() };
    }
    let proposed: unknown;
    try {
      proposed = decodeCanonicalNode(result.value.changeset);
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
    return { status: "proposed" as const, plan, evidence: evidence() };
  }
  throw new Error("unreachable compiler attempt bound");
}
