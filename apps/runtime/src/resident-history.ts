import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { type ResidentHistory, type ResidentHistoryRequest } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { lifecycleForKind, resolveLifecycleLinks } from "@clockgrove/domain";
import {
  type PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlInspectorAudit,
  PostgreSqlObjectHistoryReader,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { INSPECT_GRANT } from "./inspector.js";
import {
  EntitySelectionUnavailableError,
  kernelPayloadOf,
  PostgreSqlLivingSceneReader,
} from "./observation.js";
import { PostgreSqlCommandOwner } from "./world-commands.js";

/** A page of retained canonical life facts; no raw event or lifecycle payload crosses this boundary. */
export class PostgreSqlResidentHistoryReader {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly reader = new PostgreSqlWorldOwnerReader(client),
    private readonly branches?: Pick<PostgreSqlBranchTimelines, "readHistoryCut">,
  ) {}
  async read(
    input: ResidentHistoryRequest,
    context: TrustedExecutionContext,
  ): Promise<ResidentHistory> {
    const { stored, authorization } = await new PostgreSqlLivingSceneReader(
      this.reader,
    ).hydrateObserved(input, context);
    const state = stored.document.state;
    const links = resolveLifecycleLinks(state, input.actorId);
    const entity = state.entities.find((e) => e.objectId === input.actorId);
    if (
      (entity !== undefined && entity.spaceId !== input.spaceId) ||
      (entity === undefined && links === undefined)
    )
      throw new EntitySelectionUnavailableError();
    const before =
      input.beforeSequence === undefined
        ? stored.coveredHeadSequence + 1n
        : BigInt(input.beforeSequence);
    if (before < 1n || before > stored.coveredHeadSequence + 1n)
      throw new EntitySelectionUnavailableError();
    const cut = await this.branches?.readHistoryCut(authorization, input);
    const page = await new PostgreSqlObjectHistoryReader(this.client, cut).read(
      authorization,
      { tenantId: input.tenantId, timelineId: input.timelineId, partitionId: stored.partitionId },
      before,
    );
    const inspecting =
      context.grants.some((grant) => grant === INSPECT_GRANT) &&
      context.privacyCeiling.allowedCategories.includes("operator_evidence");
    let lifecycle: ResidentHistory["lifecycle"] = links === undefined ? null : "withheld";
    if (links !== undefined && inspecting) {
      const inspector: RuntimeAuthorizationContext = {
        ...authorization,
        privacyCeiling: context.privacyCeiling,
      };
      const audit = new PostgreSqlInspectorAudit(this.client);
      await audit.admit(inspector);
      let served = false;
      try {
        const pack = await new PostgreSqlCommandOwner(
          this.client,
          undefined,
          undefined,
          this.reader,
        ).behavior(authorization, input);
        const archetypeId =
          links.entity?.archetypeId ??
          ("archetypeId" in links.entry ? links.entry.archetypeId : undefined);
        const kind =
          archetypeId === undefined || pack.policy.lifecycle === undefined
            ? undefined
            : lifecycleForKind(pack.policy.lifecycle, archetypeId);
        lifecycle = {
          stage: kind?.stages[links.entry.stageIndex]?.name ?? null,
          stageIndex: links.entry.stageIndex,
          bornAt: links.entry.bornAt.toString(),
          generation: links.entry.generation,
        };
        served = true;
      } finally {
        await audit.record(inspector, {
          worldId: input.worldId,
          timelineId: input.timelineId,
          spaceId: input.spaceId,
          subject: "client-view",
          decision: "allow",
          reasonCode: served ? "served" : "failed",
        });
      }
    }
    const events = page.events.flatMap((event) => {
      if (!event.type.startsWith("lifecycle.")) return [];
      const payload = kernelPayloadOf(event);
      if (payload === undefined) return [];
      const p = payload as Record<string, unknown>;
      if (![p.objectId, p.childId, p.gestatingParentId, p.coParentId].includes(input.actorId))
        return [];
      const reason =
        event.type === "lifecycle.died"
          ? p.cause === "health"
            ? "Died because of health."
            : p.cause === "lifespan"
              ? "Reached the end of its lifespan."
              : "A death was recorded."
          : event.type === "lifecycle.born"
            ? "A birth was recorded."
            : event.type === "lifecycle.stage-changed"
              ? "A lifecycle stage changed."
              : event.type === "lifecycle.conceived"
                ? "A conception was recorded."
                : event.type === "lifecycle.gestation-milestone"
                  ? "A gestation milestone was reached."
                  : "A successor was intended.";
      return [
        {
          eventId: event.eventId,
          commandId: event.commandId,
          type: event.type,
          simulationTime: event.simulationTime.toString(),
          reason,
        },
      ];
    });
    return {
      version: 1,
      tenantId: input.tenantId,
      worldId: input.worldId,
      timelineId: input.timelineId,
      spaceId: input.spaceId,
      actorId: input.actorId,
      revision: state.revision.toString(),
      simulationTime: state.simulationTime.toString(),
      status:
        links === undefined ? "not_configured" : links.entry.death === null ? "alive" : "dead",
      lifecycle,
      parentIds:
        links?.parents.map((parent) =>
          "status" in parent
            ? { actorId: parent.objectId, status: parent.status }
            : parent.objectId,
        ) ?? [],
      household:
        links === undefined
          ? null
          : { householdId: links.householdId, memberIds: links.householdMembers },
      events,
      beforeSequence: page.beforeSequence?.toString() ?? null,
      archives: "withheld",
    };
  }
}
