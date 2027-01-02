import {
  array,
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
  turnAct,
} from "@clockgrove/contracts/client";

import { livingCode } from "./living-refusals.js";

interface VisitorHelp {
  readonly referral?: Readonly<{ text: string; resource: string }>;
}

export function visitorHelp(body: unknown): VisitorHelp {
  if (!body || typeof body !== "object" || !("referral" in body)) return {};
  const value = record(body.referral, "referral");
  return {
    referral: {
      text: string(value.text, "referral.text"),
      resource: string(value.resource, "referral.resource"),
    },
  };
}

export interface VisitorReceipt extends VisitorHelp {
  readonly status: "committed";
  /** Absent while the other players have yet to agree. */
  readonly accountHeld?: boolean;
  readonly scoreChanges?: readonly {
    gameId: string;
    at: string;
    act: string;
    commandId?: CommandId;
    says: string;
    worth: number;
  }[];
  readonly commandId: CommandId;
  readonly visitorSpaceId: SpaceId;
  readonly revision: string;
  readonly simulationTime: string;
  readonly nextFreeAt?: string;
  readonly complete: boolean;
  readonly others?: readonly { personaId: string; steppedOut?: "live" | "follow" | "out" }[];
  readonly clockChanges?: readonly { act: string; elapsedMs: string }[];
  readonly steppedOutBy?: string;
  readonly waitingFor?: readonly string[];
  readonly allowSkip?: boolean;
  readonly waited?: Readonly<{
    simulationTime: string;
    roused?: Readonly<{ eventId: string; text: string }>;
  }>;
  readonly eventCount: number;
  readonly stateHash: string;
  /** What a character asked to act answered; a no is a refusal with code `declined`. */
  readonly answer?: VisitorAnswer;
  /** The thing fell as the visitor tried to brace the passage. */
  readonly fallen?: true;
  readonly elementOutcomes?: readonly string[];
  /** The effect confirmed by the receipt for an act chosen from the visitor's words. */
  readonly chosenEffect?: NonNullable<ReturnType<typeof turnAct>>;
  readonly lightChanged?: true;
  readonly fasteningReason?: string;
  readonly fastening?: "barred" | "fastened" | "open" | "held" | "forced" | "tipped";
  /** What looking closely at a thing told. */
  readonly examined?: VisitorExamined;
}

export interface VisitorExamined {
  readonly targetId: string;
  readonly name: string;
  /** The article the pack declares for the name in a sentence. */
  readonly article?: string;
  readonly text: string;
  readonly facts: readonly {
    readonly fact: string;
    /** The senses that told it. */
    readonly senses: readonly string[];
    /** The fact itself: an amount is a number only to whoever holds it. */
    readonly value: number | string | readonly string[];
    readonly words: string;
  }[];
}

export type VisitorAnswer =
  | {
      readonly characterId: string;
      readonly outcome: "done" | "later";
      /** Why later, in the world's words, and the simulation time it will be. */
      readonly reason?: string;
      readonly at?: string;
    }
  /** About an order: it was `sent`, its carrier `answered` or is `kept`, or its word was `heard`. */
  | {
      readonly characterId?: string;
      readonly outcome: (typeof ORDER_ANSWERS)[number];
      readonly reason: string;
    };

const ORDER_ANSWERS = ["sent", "answered", "kept", "heard"] as const;

export interface VisitorRefusal {
  readonly code: string;
  readonly reason: string | null;
  /** The world sent a code newer than this client. */
  readonly unknownCode?: true;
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

/**
 * The act waits for an earlier one of the visitor's to end. It keeps its place and is done once,
 * though nobody asks again; the same command again says how it stands, and so do a look's `acts`.
 */
export interface VisitorWaiting extends VisitorHelp {
  readonly status: "waiting";
  readonly commandId: CommandId;
  /** The kind of act that waits. */
  readonly act: string;
  /** What still keeps them busy, and until when in simulation ms. */
  readonly doing?: Readonly<{ act: string | null; until: string; someoneElse?: true }>;
  /** How many of their acts are done before it. */
  readonly ahead: number;
  readonly startsAt: string;
  /** How soon that is, as things stand; absent while the world's clock is stopped. */
  readonly startsInMs?: number;
}

export type VisitorPreview =
  | Readonly<{ status: "accepted" }>
  | Readonly<{ status: "confirm" | "refused"; refusal: VisitorRefusal }>
  | Readonly<VisitorHelp & { status: "failed"; refused: string }>;

export function decodeVisitorPreview(body: unknown): VisitorPreview {
  const { status, refusal } = record(body, "visitor preview");
  if (status === "accepted") return { status };
  if (status !== "confirm" && status !== "refused")
    throw new ContractDecodeError("status", "unexpected visitor preview");
  const { code, reason } = record(refusal, "refusal");
  const detail = livingCode({
    code: string(code, "code"),
    reason: reason === null ? null : string(reason, "reason"),
  });
  if (!detail.unknownCode && (code === "confirmation-required") !== (status === "confirm"))
    throw new ContractDecodeError("code", "inconsistent confirmation");
  return { status, refusal: detail };
}

export type VisitorCommandResult =
  | VisitorReceipt
  | VisitorWaiting
  | Readonly<
      VisitorHelp &
        VisitorPlayReport & {
          status: "refused";
          refusal: VisitorRefusal;
          /** Present when the text was held for personal details: its tickets for the resend. */
          personalDetails?: PersonalDetailsChallenge;
        }
    >
  | Readonly<VisitorHelp & { status: "failed"; refused: string }>;

function decimal(value: unknown, path: string): string {
  const text = string(value, path);
  if (!/^(0|[1-9][0-9]*)$/u.test(text))
    throw new ContractDecodeError(path, "expected a nonnegative decimal");
  return text;
}

function decodeWaited(value: unknown): NonNullable<VisitorReceipt["waited"]> {
  const waited = record(value, "waited");
  const simulationTime = decimal(waited.simulationTime, "waited.simulationTime");
  if (waited.roused === undefined) return { simulationTime };
  const roused = record(waited.roused, "waited.roused");
  return {
    simulationTime,
    roused: {
      eventId: decodeOpaqueId(roused.eventId, "EventId"),
      text: string(roused.text, "waited.roused.text"),
    },
  };
}

function decodeAnswer(value: unknown): VisitorAnswer {
  const answer = record(value, "answer");
  const ordered = ORDER_ANSWERS.find((outcome) => outcome === answer.outcome);
  if (ordered !== undefined)
    return {
      ...(answer.characterId !== undefined && {
        characterId: string(answer.characterId, "answer.characterId"),
      }),
      outcome: ordered,
      reason: string(answer.reason, "answer.reason"),
    };
  const characterId = string(answer.characterId, "answer.characterId");
  if (answer.outcome === "done") return { characterId, outcome: "done" };
  if (answer.outcome !== "later")
    throw new ContractDecodeError("answer.outcome", "expected done or later");
  const reason = string(answer.reason, "answer.reason");
  return { characterId, outcome: "later", reason, at: decimal(answer.at, "answer.at") };
}

function factValue(value: unknown, path: string): number | string | readonly string[] {
  if (typeof value === "number") return nonNegativeInteger(value, path);
  return Array.isArray(value) ? array(value, path, string) : string(value, path);
}

function decodeExamined(value: unknown): VisitorExamined {
  const { targetId, name, article, text, facts } = record(value, "examined");
  return {
    targetId: string(targetId, "examined.targetId"),
    name: string(name, "examined.name"),
    ...(article !== undefined && { article: string(article, "examined.article") }),
    text: string(text, "examined.text"),
    facts: array(facts, "examined.facts", (each, path) => {
      const { fact, senses, value, words } = record(each, path);
      return {
        fact: string(fact, `${path}.fact`),
        senses: array(senses, `${path}.senses`, string),
        value: factValue(value, `${path}.value`),
        words: string(words, `${path}.words`),
      };
    }),
  };
}

export function decodeVisitorRefusal(value: unknown): VisitorRefusal {
  const refusal = record(value, "refusal");
  const code = string(refusal.code, "code");
  const detail = livingCode({ code, reason: refusal.reason });
  if (detail.unknownCode && refusal.reason == null) return { ...detail, reason: null };
  if (code === "world_mode_refused" && refusal.reason === null) return { code, reason: null };
  return { ...detail, reason: string(refusal.reason, "reason") };
}

function decodeWaiting(commandId: CommandId, value: Record<string, unknown>): VisitorWaiting {
  const doing = value.doing === undefined ? undefined : record(value.doing, "doing");
  return {
    status: "waiting",
    commandId,
    act: string(value.act, "act"),
    ...(doing && {
      doing: {
        act: doing.act === null ? null : string(doing.act, "doing.act"),
        until: decimal(doing.until, "doing.until"),
        ...(doing.someoneElse === true && { someoneElse: true }),
      },
    }),
    ahead: nonNegativeInteger(value.ahead, "ahead"),
    startsAt: decimal(value.startsAt, "startsAt"),
    ...(value.startsInMs !== undefined && {
      startsInMs: nonNegativeInteger(value.startsInMs, "startsInMs"),
    }),
  };
}

type VisitorPlayReport = Pick<VisitorReceipt, "others" | "clockChanges">;

function playReport(value: Readonly<Record<string, unknown>>): VisitorPlayReport {
  return {
    ...(value.others !== undefined && {
      others: array(value.others, "others", (item) => {
        const other = record(item, "other");
        const personaId = decodeOpaqueId(other.personaId, "WorldPersonaId");
        const mode = other.steppedOut;
        if (mode === undefined) return { personaId };
        if (mode !== "live" && mode !== "out" && mode !== "follow")
          throw new ContractDecodeError("steppedOut", "unknown body mode");
        return { personaId, steppedOut: mode } as const;
      }),
      clockChanges: array(value.clockChanges, "clockChanges", (item) => {
        const change = record(item, "change");
        return {
          act: string(change.act, "act"),
          ...(change.commandId !== undefined && {
            commandId: decodeOpaqueId(change.commandId, "CommandId"),
          }),
          elapsedMs: decimal(change.elapsedMs, "elapsedMs"),
        };
      }),
    }),
  };
}

/** What a committed act told its visitor, which a look's `acts` tell again of one that waited. */
export type VisitorOutcome = Pick<
  VisitorReceipt,
  | "scoreChanges"
  | "visitorSpaceId"
  | "simulationTime"
  | "nextFreeAt"
  | "waitingFor"
  | "allowSkip"
  | "waited"
  | "others"
  | "clockChanges"
  | "steppedOutBy"
  | "answer"
  | "fallen"
  | "elementOutcomes"
  | "lightChanged"
  | "fastening"
  | "examined"
>;

export function decodeOutcome(input: unknown): VisitorOutcome {
  const value = record(input, "value");
  if (value.allowSkip !== undefined && typeof value.allowSkip !== "boolean")
    throw new ContractDecodeError("allowSkip", "expected a boolean");
  return {
    visitorSpaceId: decodeOpaqueId(value.visitorSpaceId, "SpaceId"),
    ...(value.scoreChanges !== undefined && {
      scoreChanges: array(value.scoreChanges, "scoreChanges", (item) => {
        const change = record(item, "scoreChange");
        if (
          typeof change.worth !== "number" ||
          !Number.isSafeInteger(change.worth) ||
          !change.worth
        )
          throw new ContractDecodeError("worth", "expected a signed point value");
        return {
          gameId: string(change.gameId, "gameId"),
          act: string(change.act, "act"),
          ...(change.commandId !== undefined && {
            commandId: decodeOpaqueId(change.commandId, "CommandId"),
          }),
          says: string(change.says, "says"),
          at: decimal(change.at, "at"),
          worth: change.worth,
        };
      }),
    }),
    simulationTime: decimal(value.simulationTime, "simulationTime"),
    ...(value.nextFreeAt !== undefined && {
      nextFreeAt: decimal(value.nextFreeAt, "nextFreeAt"),
    }),
    ...(value.allowSkip !== undefined && { allowSkip: value.allowSkip }),
    ...(value.waitingFor !== undefined && {
      waitingFor: array(value.waitingFor, "waitingFor", (id) =>
        decodeOpaqueId(id, "WorldPersonaId"),
      ),
    }),
    ...(value.waited !== undefined && { waited: decodeWaited(value.waited) }),
    ...playReport(value),
    ...(value.steppedOutBy !== undefined && {
      steppedOutBy: decodeOpaqueId(value.steppedOutBy, "WorldPersonaId"),
    }),
    ...(value.elementOutcomes !== undefined && {
      elementOutcomes: array(value.elementOutcomes, "elementOutcomes", string),
    }),
    ...(value.lightChanged === true && { lightChanged: true }),
    ...(value.fallen === true && { fallen: true }),
    ...(typeof value.fasteningReason === "string" && { fasteningReason: value.fasteningReason }),
    ...((value.fastening === "barred" ||
      value.fastening === "fastened" ||
      value.fastening === "open" ||
      value.fastening === "held" ||
      value.fastening === "tipped" ||
      value.fastening === "forced") && { fastening: value.fastening }),
    ...(value.answer !== undefined && { answer: decodeAnswer(value.answer) }),
    ...(value.examined !== undefined && { examined: decodeExamined(value.examined) }),
  };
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
    // The act of whoever comes back into play follows the record of their return.
    const act = Array.isArray(result.events)
      ? result.events.find(({ type }) => type === "visitor.commons")
      : undefined;
    const fact = act?.payload?.fact;
    const ruling = value.ruling === undefined ? undefined : record(value.ruling, "ruling");
    const chosen = ruling?.act === undefined ? undefined : record(ruling.act, "ruling.act");
    const chosenEffect = chosen && turnAct(chosen.kind, chosen, value);
    return {
      status: "committed",
      ...visitorHelp(result),
      ...(chosenEffect && { chosenEffect }),
      ...(fact?.action === "game-account" &&
        typeof fact.held === "boolean" && { accountHeld: fact.held }),
      commandId,
      revision: decimal(value.revision, "revision"),
      complete: value.complete,
      eventCount: nonNegativeInteger(value.eventCount, "eventCount"),
      stateHash: string(value.stateHash, "stateHash"),
      ...decodeOutcome(value),
    };
  }
  if (
    result.outcome === "waiting" &&
    value.status === "waiting" &&
    (httpStatus === undefined || httpStatus === 202)
  )
    return { ...decodeWaiting(commandId, value), ...visitorHelp(result) };
  if (result.outcome === "rejected") {
    if (value.status === "refused" && (httpStatus === undefined || httpStatus === 409))
      return {
        status: "refused",
        ...visitorHelp(result),
        refusal: decodeVisitorRefusal(value.refusal),
        ...playReport(value),
      };
    if (value.status === "denied" && (httpStatus === undefined || httpStatus === 403))
      return {
        status: "refused",
        ...visitorHelp(result),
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

type Recipient = { kind: "persona"; personaId: string } | { kind: "character"; objectId: string };
type HandledThing =
  | { kind: "drop"; objectId: string }
  | { kind: "give"; objectId: string; recipient: Recipient };
type ObjectUse = "strike" | "pry" | "open" | "consume";

/** What a character can be asked to do. */
export type AskedAction =
  | { kind: "quiet" }
  | HandledThing
  | { kind: "go"; exit: string }
  | { kind: "take" | "light" | "extinguish"; objectId: string }
  | { kind: "use"; toolId: string; targetId: string; use: ObjectUse };

type SkillAct = Extract<OrdinaryAct, { kind: "move" | "mobility" | "use" | "sense" }>;
type SkillAttempt<T extends SkillAct = SkillAct> = T extends SkillAct
  ? {
      kind: "try";
      gameId: string;
      result: "good" | "fair" | "poor";
      type: `visitor.${T["kind"]}`;
      action: Omit<T, "kind" | "confirmCommandId">;
      confirmCommandId?: string;
    }
  : never;

export type VisitorAction = OrdinaryAct | SkillAttempt;

type OrdinaryAct =
  | { kind: "commons"; action: { kind: "encounter"; label: string } }
  | {
      kind: "commons";
      action: {
        kind: "game-account";
        gameId: string;
        answers: readonly { answer: string; citation: string }[];
      };
    }
  | {
      kind: "sense";
      action:
        | { kind: "light" | "extinguish"; target: string }
        | { kind: "listen" | "touch" | "smell" | "taste" };
    }
  | { kind: "fasten"; target: string; word?: string }
  | { kind: "unfasten"; target: string }
  | { kind: "force"; target: string; toolId?: string }
  | { kind: "bar"; confirmCommandId?: string; objectId: string; targetId: string }
  | { kind: "brace"; confirmCommandId?: string; objectId: string; exit: string }
  | { kind: "stand"; stepOut: true; peer?: string; follow?: string }
  | { kind: "join"; allowSkip?: boolean; name?: string }
  | { kind: "wait"; allowSkip: boolean }
  | { kind: "wait"; minutes?: number; until?: string }
  | { kind: "move"; exit: string }
  /** Looks closely at a thing, by the id or name a look gives it. */
  | { kind: "examine"; target: string; sense?: "look" | "listen" | "touch" | "smell" | "taste" }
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
      toolId?: string;
      targetId: string;
      use: string;
      confirmCommandId?: string;
    }
  /** Brings a checked upload into the visitor's hands, by its media item id. */
  | { kind: "bring"; item: string }
  /** Plays a recording or shows a photograph or film, by the id or name a look gives it. */
  | { kind: "play"; target: string }
  /** Writes on a brought photo or recording in hand; the server keeps the words apart. */
  | { kind: "write"; target: string; text: string }
  /** Tears one up for good: its file and words are erased. Warned of first, then confirmed. */
  | { kind: "tear"; target: string; confirmCommandId?: string }
  /** Answers one with the visitor's own, in their hands. */
  | { kind: "reply"; target: string; with: string }
  | {
      kind: "mobility";
      confirmCommandId?: string;
      action:
        | HandledThing
        | { kind: "pickup"; objectId: string }
        | { kind: "placeInContainer"; objectId: string; containerId: string };
    }
  | { kind: "ask"; confirmCommandId?: string; characterId: string; action: AskedAction }
  | {
      kind: "referee";
      action: string;
      toolId?: string;
      targetId?: string;
      confirmCommandId?: string;
    };

/** The acts that name the partition revision they were decided on. */
const REVISED: ReadonlySet<VisitorAction["kind"]> = new Set([
  "commons",
  "try",
  "fasten",
  "unfasten",
  "force",
  "bar",
  "brace",
  "move",
  "use",
  "mobility",
  "ask",
  "referee",
]);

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
        expected: REVISED.has(kind) ? { partitionRevision } : {},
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
