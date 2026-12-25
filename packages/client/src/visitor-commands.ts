import {
  type BrowserScope,
  type CommandId,
  ContractDecodeError,
  decodeCanonicalNode,
  decodeOpaqueId,
  encodeCanonicalNode,
  literalVersion,
  nonNegativeInteger,
  record,
  type SpaceId,
  string,
} from "@clockgrove/contracts/client";

export interface VisitorReceipt {
  readonly status: "committed";
  readonly commandId: CommandId;
  readonly visitorSpaceId: SpaceId;
  readonly revision: string;
  readonly simulationTime: string;
  readonly complete: boolean;
  readonly eventCount: number;
  readonly stateHash: string;
}

export interface VisitorRefusal {
  readonly code: string;
  readonly reason: string | null;
}

/**
 * A `personal-details` answer (docs/protocols/personal-details.md): the text held real personal
 * details. To confirm, or to correct a wrong refusal, send the same text again with the
 * `confirmation` or `correction` ticket as `personalDetailsTicket`.
 */
export interface PersonalDetailsChallenge {
  readonly outcome: "confirm" | "refused";
  readonly kinds: readonly string[];
  readonly reason: string;
  readonly confirmation?: string;
  readonly correction: string;
}

export type VisitorCommandResult =
  | VisitorReceipt
  | Readonly<{
      status: "refused";
      refusal: VisitorRefusal;
      /** Present when the text was held for personal details: its tickets for the resend. */
      personalDetails?: PersonalDetailsChallenge;
    }>
  | Readonly<{ status: "failed"; refused: string }>;

function decimal(value: unknown, path: string): string {
  const text = string(value, path);
  if (!/^(0|[1-9][0-9]*)$/u.test(text))
    throw new ContractDecodeError(path, "expected a nonnegative decimal");
  return text;
}

export function decodeVisitorRefusal(value: unknown): VisitorRefusal {
  const refusal = record(value, "refusal");
  const code = string(refusal.code, "code");
  if (code === "world_mode_refused" && refusal.reason === null) return { code, reason: null };
  return { code, reason: string(refusal.reason, "reason") };
}

/** Decode a canonical command response, optionally binding it to the submitted request. */
export function decodeVisitorCommandResult(
  body: unknown,
  expectedId?: string,
  httpStatus?: number,
): Exclude<VisitorCommandResult, { status: "failed" }> {
  const result = record(decodeCanonicalNode(body), "result");
  const commandId = decodeOpaqueId(result.commandId, "CommandId");
  if (expectedId !== undefined && expectedId !== commandId)
    throw new ContractDecodeError("commandId", "unexpected visitor command");
  const value = record(result.value, "value");
  if (
    result.outcome === "committed" &&
    value.status === "committed" &&
    (httpStatus === undefined || httpStatus === 200) &&
    typeof value.complete === "boolean"
  ) {
    return {
      status: "committed",
      commandId,
      visitorSpaceId: decodeOpaqueId(value.visitorSpaceId, "SpaceId"),
      revision: decimal(value.revision, "revision"),
      simulationTime: decimal(value.simulationTime, "simulationTime"),
      complete: value.complete,
      eventCount: nonNegativeInteger(value.eventCount, "eventCount"),
      stateHash: string(value.stateHash, "stateHash"),
    };
  }
  if (result.outcome === "rejected") {
    if (value.status === "refused" && (httpStatus === undefined || httpStatus === 409))
      return { status: "refused", refusal: decodeVisitorRefusal(value.refusal) };
    if (value.status === "denied" && (httpStatus === undefined || httpStatus === 403))
      return {
        status: "refused",
        refusal: decodeVisitorRefusal({ code: value.reasonCode, reason: value.reason }),
      };
  }
  throw new ContractDecodeError("result", "unexpected visitor result");
}

export function decodeVisitorReceipt(body: unknown): VisitorReceipt {
  const result = decodeVisitorCommandResult(body);
  if (result.status !== "committed")
    throw new ContractDecodeError("result", "expected a committed visitor command");
  return result;
}

/** What a sound may be aimed at, by the ids and exit names a look gives. */
export type VisitorSoundAim =
  | { kind: "persona"; personaId: string }
  | { kind: "character"; characterId: string }
  | { kind: "thing"; objectId: string }
  | { kind: "exit"; exit: string };

export type VisitorAction =
  | { kind: "join" }
  | { kind: "move"; exit: string }
  | { kind: "say" | "emote"; text: string }
  | { kind: "whisper"; text: string; recipient: { kind: "persona"; personaId: string } }
  | {
      kind: "sound";
      action: {
        kind: "sing" | "hum" | "whistle" | "call" | "knock" | "clap" | "noise";
        at?: VisitorSoundAim;
      };
    }
  | {
      kind: "use";
      toolId: string;
      targetId: string;
      use: "strike" | "pry" | "open" | "consume";
      confirmCommandId?: string;
    }
  | {
      kind: "referee";
      action: string;
      toolId?: string;
      targetId?: string;
      confirmCommandId?: string;
    };

export function visitorRequest(scope: BrowserScope, context: unknown, action: VisitorAction) {
  const source = record(context, "visitor context");
  literalVersion(source.version, 1, "version");
  const { tenantId, worldId, timelineId, spaceId } = scope;
  if (
    source.tenantId !== tenantId ||
    source.worldId !== worldId ||
    source.timelineId !== timelineId ||
    source.spaceId !== spaceId
  )
    throw new ContractDecodeError("scope", "unexpected visitor scope");
  const worldMembershipId = decodeOpaqueId(source.worldMembershipId, "WorldMembershipId");
  const personaId = decodeOpaqueId(source.personaId, "WorldPersonaId");
  const partitionRevision = BigInt(decimal(source.partitionRevision, "partitionRevision"));
  const commandId = crypto.randomUUID();
  const { kind, ...fields } = action;
  const payload = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  return {
    commandId,
    body: {
      schemaVersion: 1,
      ...scope,
      requireVisitorIdentity: true,
      routingEpoch: decimal(source.routingEpoch, "routingEpoch"),
      authorityEpoch: decimal(source.authorityEpoch, "authorityEpoch"),
      command: encodeCanonicalNode({
        schemaVersion: 1,
        commandId,
        type: `visitor.${kind}`,
        target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
        expected:
          kind === "move" || kind === "use" || kind === "referee" ? { partitionRevision } : {},
        issuedAt: new Date().toISOString(),
        context: { version: 1, correlationId: `correlation-${commandId}`, requestId: commandId },
        attribution: {
          worldMembershipId,
          personaId,
          effectiveActorId: personaId,
          causalRootActionId: `action-${commandId}`,
        },
        payload: { schemaVersion: 1, ...payload },
      }),
    },
  };
}
