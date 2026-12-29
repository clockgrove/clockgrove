import {
  AuthorizationRefusedError,
  NO_PRIVACY_CEILING,
  type RuntimeAuthorizationDenial,
} from "@clockgrove/application";
import {
  beliefWords,
  DEFAULT_DEED_POLICY,
  decodePerceptionRecorded,
  decodeResidentBeliefsRequest,
  type PrincipalId,
  type ResidentBeliefs,
  type ResidentBeliefsRequest,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { DEFAULT_RELATIONSHIP_POLICY, regardFor } from "@clockgrove/kernel";
import {
  DecisionNotFoundError,
  type InspectorAccess,
  type PostgreSqlClient,
  PostgreSqlDecisionCognitionReader,
  PostgreSqlInspectorAudit,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { assertIdLengths, INSPECT_GRANT } from "./inspector.js";
import {
  assertWorldCommandContext,
  PostgreSqlCommandOwner,
  publicVisitor,
  worldAuthorization,
} from "./world-commands.js";

export function decodeResidentBeliefsInput(value: unknown): ResidentBeliefsRequest {
  const input = decodeResidentBeliefsRequest(value);
  assertIdLengths([...Object.values(input.scope), input.actorId]);
  return input;
}

export class PostgreSqlResidentBeliefsInspector {
  private readonly audit: PostgreSqlInspectorAudit;
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly reader = new PostgreSqlWorldOwnerReader(client),
  ) {
    this.audit = new PostgreSqlInspectorAudit(client);
  }

  async inspect(
    input: ResidentBeliefsRequest,
    context: TrustedExecutionContext,
  ): Promise<ResidentBeliefs> {
    try {
      assertWorldCommandContext(context, input.scope, INSPECT_GRANT);
      const roles = context.roles.map(String);
      if (
        !roles.includes("owner") ||
        roles.includes("actor") ||
        context.principalId.startsWith("system:") ||
        !context.privacyCeiling.allowedCategories.includes("private_cognition")
      )
        throw new AuthorizationRefusedError("resident inspection requires owner authority");
    } catch (error) {
      await this.deny(input, context.principalId, undefined, context.correlationId);
      throw error;
    }
    const authorization = worldAuthorization(context);
    await this.audit.admit(authorization);
    let reasonCode: InspectorAccess["reasonCode"] = "failed";
    try {
      const { scope, actorId } = input;
      const {
        document: { state },
      } = await this.reader.hydrate(authorization, scope);
      const { perception, behavior } = new PostgreSqlCommandOwner(
        this.client,
        undefined,
        undefined,
        this.reader,
      ).behaviorPorts(authorization, scope);
      // A single-partition world journals every room under its one scope.
      const resident = state.entities.find((e) => e.objectId === actorId);
      if (
        !resident ||
        ((await behavior.behaviorFor()).policy.places !== undefined &&
          resident.spaceId !== scope.spaceId)
      )
        throw new DecisionNotFoundError();
      const senses = await perception.policyFor();
      const policy = (await perception.relationshipPolicyFor()) ?? DEFAULT_RELATIONSHIP_POLICY;
      const { beliefs, relationships, episodes } = await new PostgreSqlDecisionCognitionReader(
        this.client,
      ).resident(authorization, scope, actorId);
      // Only recognized parties can supply a name. Never match an anonymous height to a visitor.
      const known = new Set(relationships.map((edge) => edge.toActorId));
      for (const { deed } of beliefs) {
        if (deed?.doer?.personId) known.add(deed.doer.personId);
        if (deed?.tellerId) known.add(deed.tellerId);
        if (deed?.ownerId) known.add(deed.ownerId);
      }
      for (const episode of episodes.values())
        for (const source of episode.perceptions) {
          const { perceived } = decodePerceptionRecorded(source.payload);
          if (perceived?.actorId) known.add(perceived.actorId);
          if (perceived?.recognizedId) known.add(perceived.recognizedId);
        }
      const names = new Map<string, string>();
      for (const body of state.visitors ?? [])
        if (known.has(body.personaId))
          names.set(body.personaId, publicVisitor(state, body.personaId).name);
      const regard = [...names.keys()].sort().map((personId) => {
        const { wrongs, kindnesses, ...standing } = regardFor({
          holderId: actorId,
          personId,
          at: Number(state.simulationTime),
          beliefs,
          relationships,
          deeds: senses?.deeds ?? DEFAULT_DEED_POLICY,
          policy,
        });
        return {
          personId,
          name: names.get(personId)!,
          ...standing,
          wrongs: wrongs.map((b) => b.beliefId),
          kindnesses: kindnesses.map((b) => b.beliefId),
        };
      });
      const current = beliefs.map((revision) => {
        const episode = episodes.get(revision.episodeId);
        if (!episode) throw new Error("missing resident evidence");
        return {
          revision: {
            beliefId: revision.beliefId,
            revision: revision.revision,
            status: revision.status,
            confidence: revision.confidence,
            evidence: revision.evidence,
            episodeId: revision.episodeId,
            proposition: revision.proposition,
            acquisition: revision.provenance.acquisition,
            ...(revision.deed && { deed: revision.deed }),
            ...(revision.guess && { guess: revision.guess }),
          },
          words: beliefWords(revision, (id) => names.get(id) ?? id),
          perceptions: episode.perceptions.map(({ source, payload }) => ({
            eventId: source.eventId,
            eventType: source.eventType,
            modality: decodePerceptionRecorded(payload).modality,
          })),
        };
      });
      reasonCode = "served";
      return { version: 1, ...scope, actorId, beliefs: current, regard };
    } catch (error) {
      if (error instanceof DecisionNotFoundError) reasonCode = "not-found";
      throw error;
    } finally {
      await this.audit.record(authorization, access(input, "allow", reasonCode));
    }
  }

  deny(
    input: ResidentBeliefsRequest,
    principalId: PrincipalId,
    denial: RuntimeAuthorizationDenial | undefined,
    correlationId?: import("@clockgrove/contracts").CorrelationId,
  ): Promise<void> {
    return this.audit.record(
      {
        tenantId: input.scope.tenantId,
        principalId,
        ...(correlationId === undefined ? {} : { correlationId }),
        privacyCeiling: NO_PRIVACY_CEILING,
      },
      access(input, "deny", denial?.reasonCode ?? "authority-mismatch"),
    );
  }
}

function access(
  input: ResidentBeliefsRequest,
  decision: InspectorAccess["decision"],
  reasonCode: InspectorAccess["reasonCode"],
): InspectorAccess {
  const { worldId, timelineId, spaceId } = input.scope;
  return {
    worldId,
    timelineId,
    spaceId,
    subject: "decision-cognition",
    entryId: JSON.stringify(["resident", input.actorId]),
    decision,
    reasonCode,
  };
}
