import { join } from "node:path";
import { executeWorldCommand, RefereePrepared, VISITOR_REFEREE } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { canonicalBytes, emptyVisitorSenses } from "@clockgrove/kernel";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import {
  FIXTURE_SCOPE,
  fixtureRequest,
} from "../../../packages/application/test/journal-request-fixture.js";
import { packWorld } from "../local/world-pack.js";
import { behaviorPolicyOf, installedSpaces, visitorPolicyOf } from "../src/visitors.js";

const { birth } = await packWorld(
  join(import.meta.dirname, "../../../examples/world-packs/bellwater"),
);
const policies = birth.resources
  .filter((r) => r.kind === "policies")
  .map((r) => decodeResource(r.bytes, r.path));
const spaces = installedSpaces({
  resources: birth.resources.map((r) => ({ ...r, content: r.bytes })),
});
const policy = visitorPolicyOf(policies)!;
const behavior = behaviorPolicyOf(policies)!;
const contentHash = "bellwater";
// Each sentence starts at the same point in its scene. A carried thing travels with its holder.
// Run the command up to the journal's normal handoff to the model, without settling its choice.
export async function prepare(scene: string, action: string, index: number, hooksAtWell = false) {
  const spaceId = decodeOpaqueId("bellwater." + (scene === "hut" ? "base" : scene), "SpaceId");
  const request = fixtureRequest(
    {
      ...FIXTURE_SCOPE,
      tenantId: birth.state.tenantId,
      worldId: birth.state.worldId,
      timelineId: birth.state.timelineId,
      partitionId: birth.state.partitionId,
      spaceId,
    },
    "attempt-" + index,
    [],
  );
  const identity = {
    principalId: request.authorization.principalId,
    personaId: decodeOpaqueId("attempt-player", "WorldPersonaId"),
    worldMembershipId: decodeOpaqueId("attempt-member", "WorldMembershipId"),
  };
  const caller = {
    callerKind: "person",
    authentication: { method: "issuer-token", issuer: "fixture", authenticatedAt: 0, expiresAt: 1 },
  } as const;
  const alias = "shared.referee";
  const lantern = decodeOpaqueId("bellwater.lantern", "ObjectId");
  const held =
    scene === "hut"
      ? []
      : scene === "mouth"
        ? [lantern]
        : [lantern, decodeOpaqueId("bellwater.key", "ObjectId")];
  const state = createWorldState({
    ...birth.state,
    entities: birth.state.entities.map((e) =>
      held.includes(e.objectId) || (hooksAtWell && e.objectId === "bellwater.hooks")
        ? { ...e, spaceId }
        : e,
    ),
  });
  const command = {
    ...request.command,
    type: VISITOR_REFEREE,
    expected: { partitionRevision: state.revision },
    attribution: {
      ...request.command.attribution,
      ...identity,
      effectiveActorId: identity.personaId,
    },
    payload: { schemaVersion: 1, action },
  };
  try {
    const result = await executeWorldCommand(
      {
        ...request,
        authorization: { ...request.authorization, ...caller },
        authorityDecision: {
          ...request.authorityDecision,
          inputs: {
            ...request.authorityDecision.inputs,
            ...caller,
            ...identity,
            grants: [decodeOpaqueId("runtime:world-command", "GrantRef")],
          },
        },
        command,
        commandBytes: canonicalBytes(command),
        route: request.route!,
      },
      {
        visitors: { policy, contentHash, spaceDefinitions: spaces },
        behavior: {
          behaviorFor: async () => ({
            schemaVersion: 1,
            packId: "bellwater",
            packVersion: behavior.version,
            archetypes: state.entities.map((e) => e.archetypeId),
            policy: behavior,
            contentHash,
          }),
        },
        referee: {
          alias,
          words: {
            alias,
            around: {
              people: [],
              passed: [],
              residents: scene === "hut" ? [{ id: "bellwater.hermit", name: "Hermit" }] : [],
            },
          },
          dispatch: async () => {
            throw new Error("unexpected dispatch");
          },
        },
        journal: {
          async executeWorldCommand(_, step) {
            const append = step({
              document: { state, randomState: birth.randomState, schedules: [] },
              schedules: [],
              coveredHeadSequence: 0n,
              revision: state.revision,
              packContentHash: contentHash,
              visitorAnchor: spaceId,
              visitorSenses: { ...emptyVisitorSenses, burning: scene === "well" ? [lantern] : [] },
              holdings: {
                possessions: held.map((objectId) => ({
                  objectId,
                  holder: { kind: "persona", personaId: identity.personaId },
                })),
                presentPersonas: [],
              },
            });
            return {
              receiptVersion: 2,
              value: append.stableResult,
              events: [],
              projectionDelta: null,
            };
          },
        },
      },
    );
    throw new Error(JSON.stringify(result.value));
  } catch (error) {
    if (error instanceof RefereePrepared && error.prepared.request.menu)
      return { ...error.prepared.request, menu: error.prepared.request.menu };
    throw error;
  }
}
