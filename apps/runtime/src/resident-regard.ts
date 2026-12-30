import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  DEFAULT_RELATIONSHIP_POLICY,
  type DeedAnswer,
  deedAnswer,
  regardFor,
  sensesOf,
  VISITOR_BODY_KIND,
  visitorAudience,
  visitorFactRecord,
  visitorsOf,
} from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlWorldOwnerReader,
  readResidentDeeds,
} from "@clockgrove/persistence";
import { PostgreSqlCommandOwner, worldAuthorization } from "./world-commands.js";

/** How a resident meets whoever speaks to it now. `clear` is one whose wrongs it has let go. */
export type TalkRegard = (DeedAnswer | { readonly kind: "clear" }) & {
  /** What it says of its promise, which a question comes before. */
  readonly promise: readonly string[];
};

/**
 * What a resident makes of the visitor speaking to it, from the deeds it believes at this moment and
 * what it can see of them. Undefined when it holds nothing, or cannot tell who they are. A voice
 * names nobody: a pack's `knownSounds` lists its own actors alone.
 */
export async function readTalkRegard(
  client: PostgreSqlClient,
  context: TrustedExecutionContext,
  scope: Parameters<PostgreSqlCommandOwner["behaviorPorts"]>[1],
  residentId: string,
): Promise<TalkRegard | undefined> {
  const { principalId, worldMembershipId, personaId } = context;
  if (!worldMembershipId || !personaId) return;
  const authorization = worldAuthorization(context);
  const reader = new PostgreSqlWorldOwnerReader(client);
  const { behavior, perception } = new PostgreSqlCommandOwner(
    client,
    undefined,
    undefined,
    reader,
  ).behaviorPorts(authorization, scope);
  const senses = await perception.policyFor();
  const map = await behavior.visitorPolicyFor();
  if (!senses?.deeds || !map) return;
  const held = await readResidentDeeds(client, authorization, scope, residentId);
  if (held === "malformed-row" || held.beliefs.length === 0) return;
  const { state } = (await reader.hydrate(authorization, scope)).document;
  const visitor = { principalId, worldMembershipId, personaId };
  const visitors = visitorsOf(state);
  const body = visitors.body(visitor);
  const resident = state.entities.find(({ objectId }) => objectId === residentId);
  if (!body?.spaceId || !resident) return;
  const facts = await behavior.visitorFactsFor();
  const { seen, reduced } = visitorAudience(
    state,
    body.spaceId,
    { ...visitor, policy: { ...map, facts }, senses: sensesOf(visitors, visitor) },
    senses,
  );
  const recognized = seen.includes(resident.objectId);
  const build = visitorFactRecord({ facts }, VISITOR_BODY_KIND, "height");
  const height =
    (recognized || reduced.includes(resident.objectId)) &&
    !build?.secret &&
    (build?.value === "short" || build?.value === "ordinary" || build?.value === "tall")
      ? build.value
      : undefined;
  const input = {
    ...held,
    holderId: residentId,
    personId: personaId,
    deeds: senses.deeds,
    at: Number(state.simulationTime),
    policy: (await perception.relationshipPolicyFor()) ?? DEFAULT_RELATIONSHIP_POLICY,
  };
  const { ask, kept } = map.entities.find(({ id }) => id === residentId)?.manner?.promise ?? {};
  const promise = [ask, kept].filter((line) => line !== undefined);
  const answer = deedAnswer(input, { recognized, height });
  if (answer) return { ...answer, promise };
  const wronged = held.beliefs.some(
    ({ deed, proposition: { relation } }) =>
      deed?.doer?.personId === personaId &&
      !deed.allowed &&
      relation !== "gave" &&
      relation !== "returned",
  );
  return recognized && wronged && regardFor(input).wrongs.length === 0
    ? { kind: "clear", promise }
    : undefined;
}
