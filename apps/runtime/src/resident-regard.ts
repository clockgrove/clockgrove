import {
  type ConversationResponse,
  type planQuestion,
  promptMemories,
} from "@clockgrove/application";
import { isSpeech } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  DEFAULT_RELATIONSHIP_POLICY,
  type DeedAnswer,
  deedAnswer,
  regardFor,
  residentVoteAnswer,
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

/**
 * Answer only from the same revisions both admitted for this turn and still held by this resident.
 * Undefined when asked how something went that no such plan names: ordinary memory answers that.
 */
export async function readPlanAnswer(
  client: PostgreSqlClient,
  context: TrustedExecutionContext,
  scope: Parameters<PostgreSqlCommandOwner["behaviorPorts"]>[1],
  residentId: string,
  { upcoming, subject }: NonNullable<ReturnType<typeof planQuestion>>,
  prompt: string,
): Promise<ConversationResponse | undefined> {
  const usage = { inputTokens: 0, outputTokens: 0, costMicrousd: 0, calls: 0 };
  const unknown = { text: "I don't know.", usage };
  const unplanned = upcoming || !subject ? unknown : undefined;
  const admitted = promptMemories(prompt).filter(
    ({ record, how }) => record.kind === "belief" && how.way === "told",
  );
  if (!admitted.length) return unplanned;
  const authorization = worldAuthorization(context);
  const held = await readResidentDeeds(client, authorization, scope, residentId);
  if (held === "malformed-row") return unknown;
  const reader = new PostgreSqlWorldOwnerReader(client);
  const { behavior } = new PostgreSqlCommandOwner(
    client,
    undefined,
    undefined,
    reader,
  ).behaviorPorts(authorization, scope);
  const map = await behavior.visitorPolicyFor();
  const now = (await reader.hydrate(authorization, scope)).document.state.simulationTime;
  let named = false;
  const reports = held.beliefs.flatMap(
    ({ beliefId, revision, plan, simulationTime, provenance }) => {
      if (!plan || provenance.ownerActorId !== residentId || BigInt(simulationTime) > now)
        return [];
      const memory = admitted.find(
        ({ record }) => record.id === beliefId && record.revision === revision,
      );
      const place = map?.spaces.find(({ id }) => id === plan.placeId)?.name;
      if (!memory || !place) return [];
      if (subject && ![plan.who, plan.what].some((value) => value.toLowerCase() === subject))
        return [];
      named = true;
      const future = BigInt(plan.at) > now;
      if (upcoming ? !future || plan.status !== "planned" : future && plan.status !== "cancelled")
        return [];
      return [{ plan, place, memory }];
    },
  );
  const report = reports.sort((a, b) =>
    upcoming ? a.plan.at - b.plan.at : b.plan.at - a.plan.at,
  )[0];
  if (!report) return named ? unknown : unplanned;
  const {
    plan: { who, what, at, status },
    place,
    memory: { how, record },
  } = report;
  const when = `at ${place} for ${at} ms`;
  const claim =
    status === "planned"
      ? `${who} planned ${what} ${when}.`
      : `${who}'s ${what} ${when} ${status === "happened" ? status : `was ${status}`}.`;
  if (!isSpeech(claim)) return unknown;
  const words = "Someone told me";
  const uncertain = status === "planned" && !upcoming ? " I don't know how it went." : "";
  return {
    text: `${claim}${uncertain}`,
    sources: [{ claim, words, how, record }],
    usage,
  };
}

/** Read this speaker's own ballot or intent from the same world the visitor is in. */
export async function readVoteAnswer(
  client: PostgreSqlClient,
  context: TrustedExecutionContext,
  scope: Parameters<PostgreSqlCommandOwner["behaviorPorts"]>[1],
  residentId: string,
) {
  const authorization = worldAuthorization(context);
  const reader = new PostgreSqlWorldOwnerReader(client);
  const { behavior } = new PostgreSqlCommandOwner(
    client,
    undefined,
    undefined,
    reader,
  ).behaviorPorts(authorization, scope);
  const map = await behavior.visitorPolicyFor();
  if (!map?.commons?.voters?.some((voter) => voter.residentId === residentId)) return;
  const { state } = (await reader.hydrate(authorization, scope)).document;
  if (!state.commons?.proposals.length)
    return residentVoteAnswer(state, map, residentId) ?? "I have no vote to report.";
  const { policy } = await behavior.behaviorFor();
  return (
    residentVoteAnswer(
      state,
      { ...map, ...(policy.ownership && { ownership: policy.ownership }) },
      residentId,
    ) ?? "I have no vote to report."
  );
}

/** Repeat only the reasons this speaker gave in the visitor's current public quotes. */
export async function readPriceAnswer(
  client: PostgreSqlClient,
  context: TrustedExecutionContext,
  scope: Parameters<PostgreSqlCommandOwner["look"]>[0],
  residentId: string,
) {
  if (!context.personaId || !context.worldMembershipId) return;
  const { quotes } = await new PostgreSqlCommandOwner(client).look(scope, context);
  const reasons = new Set(
    quotes?.flatMap((q) => q.speakers.filter((s) => s.id === residentId).map((s) => s.reason)),
  );
  return reasons.size === 1 ? [...reasons][0] : undefined;
}
