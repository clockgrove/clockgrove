import { computePayloadHash } from "@clockgrove/application";
import { decodeCanonicalNode } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type AccountEvidence,
  accountAction,
  samePerson,
  worldEventRole,
} from "@clockgrove/domain";
import { namedForAccount, type WorldSemanticEvent } from "@clockgrove/kernel";
import {
  accountRecord,
  eventPlaces,
  keepsNotebook,
  type PostgreSqlClient,
  type PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { guestCitation } from "./guest-citations.js";
import { readNotebook } from "./notebook.js";
import type { RuntimeScope } from "./types.js";
import { visitorPolicyOf } from "./visitors.js";
import { worldAuthorization } from "./world-commands.js";

/** Nothing in a command can supply evidence. The locked act also checks this read's head. */
export async function readAccountEvidence(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  payload: unknown,
): Promise<AccountEvidence | undefined> {
  if (!payload || typeof payload !== "object" || !("action" in payload)) return;
  const parsed = accountAction.safeParse(payload.action);
  if (!parsed.success) return;
  return accountEvidence(
    client,
    reader,
    scope,
    context,
    parsed.data.gameId,
    parsed.data.answers.map((a) => a.citation),
  );
}

/** A hint can use only causes the caller has in their notebook. */
export async function accountEvidence(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  gameId: string,
  citations?: string[],
): Promise<AccountEvidence | undefined> {
  const { personaId, worldMembershipId, principalId } = context;
  if (!personaId || !worldMembershipId) return;
  const authorization = worldAuthorization(context);
  const stored = await reader.hydrate(authorization, scope);
  const { state } = stored.document;
  const open = state.games?.open.find((one) => one.gameId === gameId);
  if (
    !open?.players.some(
      (one) =>
        one.status === "playing" && samePerson(one, { personaId, worldMembershipId, principalId }),
    )
  )
    return;
  const installed = await reader.installedResources(authorization, scope, "policies");
  const policy = visitorPolicyOf(
    installed.resources.map(({ content, path }) => decodeResource(content, path)),
  );
  const claims = policy?.games?.find((one) => one.id === open.game)?.question;
  if (!claims) return;
  const head = stored.coveredHeadSequence;
  const place = { ...scope, partitionId: stored.partitionId, personaId, worldMembershipId };
  const record: AccountEvidence["record"][number][] = [];
  for (const { event, answer, role } of claims) {
    const type = role
      ? event
      : event === "joined" || event === "moved"
        ? "VisitorTransition"
        : "visitor.mobility";
    const root = await accountRecord(client, authorization, place, type, role ? null : event, head);
    let value: string | null = null;
    if (root && computePayloadHash(root.payload) === root.hash) {
      if (role) {
        const fact = decodeCanonicalNode(root.payload.kernelEvent) as WorldSemanticEvent;
        const id = fact.type === event ? worldEventRole(fact, role) : null;
        value = namedForAccount(state.entities, id, answer);
      } else if (answer === "person") value = root.persona;
      else if (answer === "place" && typeof root.payload.spaceId === "string")
        value = root.payload.spaceId;
      else if (answer === "thing") {
        const action = root.payload.action;
        if (
          action &&
          typeof action === "object" &&
          "objectId" in action &&
          typeof action.objectId === "string"
        )
          value = action.objectId;
      }
    }
    record.push({ answer: value, causes: root?.causes ?? [] });
  }
  // Notebook pages expose signed citations, while receipts can supply journal ids.
  // Resolve only causes of these claims and still require a personal notebook entry.
  const submitted = new Set(citations);
  const signed = citations?.some((id) => id.startsWith("perceived:"));
  const references = new Map<string, string[]>();
  for (const { causes } of record) {
    for (const id of causes) {
      const refs = signed ? [id, guestCitation(id)] : [id];
      const matching = citations ? refs.filter((ref) => submitted.has(ref)) : refs;
      if (matching.length) references.set(id, matching);
    }
  }
  const ids = [...references.keys()];
  const positions = (await keepsNotebook(client, authorization, scope, policy?.notebook))
    ? await eventPlaces(client, authorization, place, ids, 0n)
    : new Map<string, bigint>();
  const learned = new Set<string>();
  for (const [id, sequence] of positions) {
    if (learned.has(id) || sequence > head) continue;
    const page = await readNotebook(client, reader, undefined, scope, context, {
      before: { sequence: sequence + 1n },
    });
    if ("entries" in page)
      for (const entry of page.entries)
        if (positions.has(entry.eventId)) learned.add(entry.eventId);
  }
  const refsFor = (id: string) => references.get(id) ?? [];
  return {
    head,
    claims,
    learned: [...learned].flatMap(refsFor),
    record: record.map(({ answer, causes }) => ({ answer, causes: causes.flatMap(refsFor) })),
  };
}
