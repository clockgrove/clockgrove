import type { VisitorBody } from "@clockgrove/domain";
import { isPlaced, type WorldVisitors } from "@clockgrove/kernel";

/** Whom a visitor act names or is aimed at, if a persona, and whether it gives them something. */
export function namedPersona(
  payload: unknown,
):
  | { readonly personaId: string; readonly gift: boolean; readonly permission?: boolean }
  | undefined {
  type Targeted = { recipient?: { kind: string; personaId: string } };
  type Given = Targeted & {
    personId?: unknown;
    kind?: unknown;
    to?: unknown;
    at?: Targeted["recipient"];
  };
  const input = payload as (Targeted & { action?: Given }) | null;
  // Part of an amount is given to whoever is named, a visitor or a character, and so is an owner's yes.
  const { kind } = input?.action ?? {};
  if (kind === "ask-hold" && typeof input?.action?.personId === "string")
    return { personaId: input.action.personId, gift: false };
  if ((kind === "amount-give" || kind === "own-allow") && typeof input?.action?.to === "string")
    return { personaId: input.action.to, gift: true, permission: kind === "own-allow" };
  const recipient = input?.action?.recipient ?? input?.recipient ?? input?.action?.at;
  return recipient?.kind === "persona"
    ? { personaId: recipient.personaId, gift: input?.action?.recipient !== undefined }
    : undefined;
}

/** Resolve the same recipient for a manual act and one performed later under current rights. */
export function visitorRecipients(
  visitors: WorldVisitors,
  payload: unknown,
  spaceId: VisitorBody["spaceId"],
  authorized: (body: VisitorBody) => boolean,
) {
  const named = namedPersona(payload);
  let candidates = named ? visitors.using(named.personaId) : [];
  // Resolve the last holder before checking presence. A namesake cannot take an absent player's gift.
  if (named?.gift) candidates = [...candidates].sort((a, b) => b.turn - a.turn).slice(0, 1);
  const eligible = candidates.filter((body) => isPlaced(body) && authorized(body));
  const local = eligible.filter((body) => body.spaceId === spaceId);
  const recipient = local.length === 1 ? local[0] : undefined;
  return {
    candidates,
    holdings: {
      presentPersonas: named?.permission
        ? eligible.map((body) => body.personaId)
        : recipient
          ? [recipient.personaId]
          : [],
      ...(recipient && {
        presentRecipient: {
          recipientPersonaId: recipient.personaId,
          recipientPrincipalId: recipient.principalId,
          recipientWorldMembershipId: recipient.worldMembershipId,
        },
      }),
    },
  };
}
