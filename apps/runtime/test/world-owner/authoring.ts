import {
  type BranchChangesetCatalog,
  decodeCanonicalNode,
  type ForkResult,
  type RuntimeAuthorizationScope,
} from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { recordCommittedRuleFirings } from "../../src/rule-firings.js";
import { PostgreSqlCommandOwner } from "../../src/world-commands.js";
import { advanceCommand } from "../world-fixture.js";
import { fixtureForkAuthor, forkFixtureWorld } from "./fork.js";
import type { NativeWorldOwner } from "./native-harness.js";

export function authoringBranches(client: PostgreSqlClient) {
  return new PostgreSqlBranchTimelines(client, {
    artifacts: new PostgreSqlArtifactStore(client),
    decodeResource,
  });
}

export async function authoringFixture(owner: NativeWorldOwner, name: string, fork?: ForkResult) {
  await owner.sql(
    "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-author') WHERE principal_id='principal-runtime' AND NOT ('runtime:world-author'=ANY(grants))",
  );
  const cut = fork ?? (await forkFixtureWorld(owner, name));
  const head = cut.manifest.partitionHeads[0]!;
  const author = fixtureForkAuthor(owner, name);
  const scope = {
    tenantId: cut.manifest.tenantId,
    worldId: cut.manifest.worldId,
    timelineId: cut.branchTimelineId,
    spaceId: head.spaceId,
  };
  const base = {
    timelineId: cut.manifest.parentTimelineId,
    heads: cut.manifest.partitionHeads.map((h) => ({
      partitionId: h.partitionId,
      revision: BigInt(h.stateRevision),
    })),
  };
  const common = {
    source: { kind: "hand-authored", authorRef: author.principalId },
    base,
    assumptions: [],
    questions: [],
    expectedEffects: [],
    risks: [],
    compiler: { name: "hand", version: "1" },
  };
  const catalog: BranchChangesetCatalog = {
    packContentHash: cut.manifest.pack.contentHash,
    pack: {
      archetypes: [],
      componentTypes: [],
      relationshipKinds: [],
      assets: [],
      policies: [],
      components: [],
      relationships: [],
      rules: [],
      schedules: [],
      assetBindings: [],
      policySlots: [],
    },
    commands: [],
    commandEffects: [],
  };
  return { cut, head, author, scope, base, common, catalog };
}

export function authoringIntent<Operations extends readonly unknown[]>(
  common: Awaited<ReturnType<typeof authoringFixture>>["common"],
  changesetId: string,
  grants: readonly string[],
  operations: Operations,
  intentSummary = changesetId,
) {
  return {
    ...common,
    changesetId,
    intentSummary,
    requiredGrants: grants.map((grant) => ({ grant })),
    operations,
  };
}

export function rainSeed(value: number) {
  return {
    opId: "rain",
    action: "seed",
    kind: "environment",
    field: "weather.rainIntensity",
    value,
  };
}

export function authoringPhysicalState(
  owner: NativeWorldOwner,
  scope: RuntimeAuthorizationScope,
  timelineId: string,
) {
  return owner.withSqlClient(async (db) => {
    const row = await db.query(
      "SELECT document FROM clockgrove.partition_states WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4",
      [scope.tenantId, scope.worldId, timelineId, scope.spaceId],
    );
    return (
      decodeCanonicalNode((row.rows[0] as { document: unknown }).document) as { state: WorldState }
    ).state;
  });
}

export async function settleAuthoringRules(
  owner: NativeWorldOwner,
  client: PostgreSqlClient,
  ctx?: Awaited<ReturnType<typeof authoringFixture>>,
) {
  const scope = ctx?.scope ?? decodeBrowserScope(owner.scope);
  const partition = {
    ...scope,
    partitionId:
      ctx?.head.partitionId ??
      decodeOpaqueId(`${owner.world.birth.world.partitionId}:${scope.spaceId}`, "PartitionId"),
  };
  // Caller connections may retain a runtime role after their scoped transactions end.
  const progress = () =>
    owner.withSqlClient(async (reader) => {
      const result = await reader.query(
        `SELECT coalesce(max(e.partition_sequence),0)::text AS head,
        coalesce((SELECT covered_sequence FROM clockgrove.rule_pass_cursors WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=$4),$5::bigint)::text AS covered,
        (SELECT count(*) FROM clockgrove.rule_firings WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=$4 AND disposition='pending')::text AS pending
       FROM clockgrove.events e WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=$4`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          partition.partitionId,
          ctx?.head.headSequence ?? "0",
        ],
      );
      return result.rows[0] as { head: string; covered: string; pending: string };
    });
  const commander = new PostgreSqlCommandOwner(client);
  const artifacts = new PostgreSqlArtifactStore(client);
  const deadline = performance.now() + 30_000;
  let cut = await progress();
  for (;;) {
    const result = await recordCommittedRuleFirings(
      client,
      artifacts,
      {
        scope: partition,
        partitionSequence: BigInt(cut.head),
      },
      {
        submit: (where, firing) => commander.submitRule(where, firing),
      },
    );
    cut = await progress();
    if (!result.continue && BigInt(cut.covered) >= BigInt(cut.head) && cut.pending === "0") return;
    if (performance.now() >= deadline)
      throw new Error("authoring rules did not reach the partition head within 30 seconds");
  }
}

export function enablePreviewInspection(owner: NativeWorldOwner) {
  return owner.sql(
    `UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-author','runtime:world-observe','runtime:world-inspect'])), privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","conversation"]}' WHERE principal_id='principal-runtime' AND timeline_id='${owner.scope.timelineId}'`,
  );
}

/** Submit a normal public command at the preview's current physical head. */
export async function submitAuthoringBranchCommand(
  owner: NativeWorldOwner,
  scope: RuntimeAuthorizationScope,
  key: string,
  type: string,
  payload: Record<string, unknown>,
) {
  const timelineId = decodeOpaqueId(scope.timelineId, "TimelineId");
  const state = await authoringPhysicalState(owner, scope, scope.timelineId);
  const command = advanceCommand(owner.world, key, 0n, state.revision);
  return owner.submit(
    { ...command, type, payload, target: { ...command.target, timelineId } },
    { timelineId },
  );
}
