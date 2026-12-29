import { ContractDecodeError } from "@clockgrove/contracts";
import type { VisitorBody, WorldState } from "@clockgrove/domain";
import { isPlaced, type WorldVisitors } from "@clockgrove/kernel";
import { AuthorizationRefusedError } from "./authentication.js";
import { VISITOR_COMMONS } from "./visitor/events.js";
import type {
  DecideVisitorAct,
  InstalledVisitorPolicy,
  VisitorActFields,
  VisitorFamily,
  VisitorPayload,
} from "./visitor/family.js";
import { isRecord } from "./visitor/reading.js";
import { familiesOf, replayVisitorEvent } from "./visitor/registered.js";
import type { WorldCommandRequest } from "./world-command.js";

export type { InstalledVisitorPolicy } from "./visitor/family.js";

/** Every action `visitor.commons` carries: commons, plot and trade actions. */
export type VisitorCommonsAction = NonNullable<VisitorActFields["commons"]>;

/** The grant a visitor command needs. */
export function visitorCommandGrant(type: string): string {
  return familiesOf(type)[0]?.grant?.(type) ?? "runtime:world-command";
}

export function isVisitorCommand(type: string) {
  return familiesOf(type).length > 0;
}

/** A visitor's command that is theirs to send: the family it is one of, and what it decides. */
export interface AdmittedVisitorAct {
  readonly family: VisitorFamily;
  readonly decide: DecideVisitorAct<VisitorActFields>;
  /** The ordinary act it carries, admitted as if it had been sent alone. */
  readonly carried?: AdmittedVisitorAct & {
    readonly command: { readonly type: string; readonly payload: VisitorPayload };
  };
}

/** Only the authenticated persona may act. The journal also checks current membership under lock. */
export function admitVisitorAct(
  request: WorldCommandRequest,
  installed?: InstalledVisitorPolicy,
): AdmittedVisitorAct {
  const {
    command,
    authorization,
    authorityDecision: { inputs },
  } = request;
  const { attribution, payload } = command;
  if (
    !installed ||
    request.clockCommand ||
    command.target.kind !== "world" ||
    command.target.id !== command.target.worldId ||
    authorization.callerKind !== "person" ||
    authorization.authentication?.method !== "issuer-token" ||
    inputs.callerKind !== "person" ||
    inputs.authentication?.method !== "issuer-token" ||
    inputs.principalId !== authorization.principalId ||
    attribution.principalId !== authorization.principalId ||
    !inputs.personaId ||
    inputs.personaId !== attribution.personaId ||
    attribution.effectiveActorId !== inputs.personaId ||
    !inputs.worldMembershipId ||
    inputs.worldMembershipId !== attribution.worldMembershipId ||
    !inputs.grants.some((grant) => grant === visitorCommandGrant(command.type)) ||
    !inputs.privacyCeiling.allowedCategories.some((category) => category === "public_scene") ||
    !authorization.privacyCeiling.allowedCategories.some((category) => category === "public_scene")
  )
    throw new AuthorizationRefusedError("You do not have permission to visit this world.");
  const { personaId } = inputs;
  const admit = (type: string, sent: unknown): AdmittedVisitorAct => {
    if (isRecord(sent) && sent.schemaVersion === 1)
      for (const family of familiesOf(type)) {
        const decide = family.decode({ type, payload: sent, installed, personaId });
        if (!decide) continue;
        const inner = family.carries?.({ payload: sent });
        const carried = inner && { ...admit(inner.type, inner.payload), command: inner };
        return { family, decide, ...(carried && { carried }) } as AdmittedVisitorAct;
      }
    throw new ContractDecodeError("command.payload", "expected a visitor action");
  };
  return admit(command.type, payload);
}

/** What `admitVisitorAct` decides, for a caller that needs no more than the answer. */
export function visitorAction(
  request: WorldCommandRequest,
  installed?: InstalledVisitorPolicy,
): DecideVisitorAct<VisitorActFields> {
  return admitVisitorAct(request, installed).decide;
}

/** Apply one recorded `visitor.commons` fact, and the revision it took. */
export function replayCommons(state: WorldState, payload: unknown): WorldState {
  return replayVisitorEvent(state, { type: VISITOR_COMMONS, payload });
}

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
