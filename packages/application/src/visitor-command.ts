import {
  ContractDecodeError,
  decodeOpaqueId,
  type ObjectId,
  type PrincipalId,
  type SpaceId,
  type WorldMembershipId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  applyCommonsFact,
  type CommonsFact,
  createWorldState,
  DomainValidationError,
  parseVisitorTradeFact,
  type VisitorPlotFact,
  type VisitorTradeFact,
  type WorldState,
} from "@clockgrove/domain";
import type {
  CarryingFact,
  CommonsAction,
  decideVisitorSense,
  decideVisitorUse,
  VisitorMediaFact,
  VisitorPlotAction,
  VisitorSenses,
  VisitorTradeAction,
} from "@clockgrove/kernel";
import {
  applyVisitorPlotFact,
  applyVisitorTradeFact,
  commonsVisitorMap,
  decideVisitorAction,
  replayVisitorTransition,
  resolveResidentSpeechAudience,
  resolveVisitorSpeechAudience,
  type VisitorMap,
  type VisitorTransition,
  type WorldPerceptionPolicy,
} from "@clockgrove/kernel";
import { AuthorizationRefusedError } from "./authentication.js";
import {
  VISITOR_ANSWER,
  VISITOR_BRING,
  VISITOR_COMMONS,
  VISITOR_PLAY,
  VISITOR_REFEREE,
  VISITOR_SENSE,
  VISITOR_USE,
  VISITOR_WITHDRAW,
} from "./event-registry.js";
import type { StoredEvent } from "./journal-reader.js";
import { computePayloadHash } from "./journal-verification.js";
import { PartitionStateIntegrityError } from "./partition-state.js";
import { decodeLocalAction } from "./visitor-mobility.js";
import type { WorldCommandRequest } from "./world-command.js";

// Persistence reads visits without a dependency on the kernel.
export { placeAfter } from "@clockgrove/kernel";

export interface InstalledVisitorPolicy {
  readonly contentHash: string;
  readonly policy: VisitorMap;
  /** The pack's plain facts a carrying world weighs bodies and things by; none for other worlds. */
  readonly facts?: readonly CarryingFact[];
  readonly spaceDefinitions?: readonly {
    id: string;
    version: number;
    parent: { id: string; version: number } | null;
    frame: { frameId: string };
  }[];
}

function speechKind(type: string) {
  if (type === "visitor.say" || type === VISITOR_ANSWER) return "say";
  if (type === "visitor.emote") return "emote";
  if (type === "visitor.whisper") return "whisper";
  return undefined;
}

interface Speech {
  readonly kind: "say" | "emote" | "whisper";
  readonly text: string;
  readonly recipientPersonaId?: WorldPersonaId;
  readonly recipientActorId?: ObjectId;
  /** The resident who says it, answering the visitor whose command this is. */
  readonly speakerActorId?: ObjectId;
}

/** Visitor speech the runtime accepts: 1 to 512 well-formed characters, not only spaces, no NUL. */
export function validSpeechText(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.length <= 512 &&
    text.trim() !== "" &&
    !text.includes("\u0000") &&
    text.isWellFormed()
  );
}

function speechRecipient(value: unknown) {
  if (value && typeof value === "object" && Object.keys(value).length === 2 && "kind" in value) {
    if (value.kind === "persona" && "personaId" in value)
      return { recipientPersonaId: decodeOpaqueId(value.personaId, "WorldPersonaId") };
    if (value.kind === "character" && "characterId" in value)
      return { recipientActorId: decodeOpaqueId(value.characterId, "ObjectId") };
  }
  throw new ContractDecodeError(
    "command.payload.recipient",
    "expected a visitor persona or a character",
  );
}

/**
 * The grant a visitor command needs. Taking a deleted thing out needs only what erasing its file and
 * words needed, so a narrowed caller never leaves the thing standing.
 */
export function visitorCommandGrant(type: string): string {
  return type === VISITOR_WITHDRAW ? "runtime:world-observe" : "runtime:world-command";
}

export function isVisitorCommand(type: string) {
  return (
    type === VISITOR_USE ||
    type === VISITOR_SENSE ||
    type === VISITOR_REFEREE ||
    type === VISITOR_COMMONS ||
    type === VISITOR_PLAY ||
    type === VISITOR_BRING ||
    type === VISITOR_WITHDRAW ||
    speechKind(type) !== undefined ||
    type === "visitor.mobility" ||
    type === "visitor.join" ||
    type === "visitor.leave" ||
    type === "visitor.move"
  );
}

function decodeSense(value: unknown): Parameters<typeof decideVisitorSense>[3] {
  if (value && typeof value === "object" && "kind" in value) {
    const { kind } = value;
    const length = Object.keys(value).length;
    if ((kind === "listen" || kind === "touch") && length === 1) return { kind };
    if (
      (kind === "light" || kind === "extinguish") &&
      length === 2 &&
      "target" in value &&
      typeof value.target === "string"
    )
      return { kind, target: value.target };
  }
  throw new ContractDecodeError("command.payload.action", "expected a visitor sense action");
}

const COMMONS_ACTION_FIELDS: Readonly<Record<CommonsAction["kind"], readonly string[]>> = {
  claim: [],
  build: ["exit", "returnExit", "name", "description"],
  describe: ["spaceId", "name", "description"],
  share: ["spaceId", "personaId"],
  access: ["spaceId", "entry"],
  make: ["recipeId"],
  name: ["objectId", "name", "description"],
  propose: ["settingId", "optionId"],
  vote: ["proposalId", "choice"],
};

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

const PLOT_ACTION_FIELDS: Readonly<Record<VisitorPlotAction["kind"], readonly string[]>> = {
  "plot-claim": ["plotId"],
  "plot-allow": ["plotId", "personaId", "uses"],
  "plot-water": ["plotId", "quantity"],
  "plot-harvest": ["plotId", "quantity"],
  "plot-clear": ["plotId"],
  "plot-plant": ["plotId"],
  "plot-fill": ["plotId", "sourceObjectId"],
};

function plotField(field: string, value: unknown): boolean {
  if (field === "uses") return isStringArray(value);
  if (field === "quantity") return Number.isSafeInteger(value);
  return typeof value === "string";
}

function decodePlotAction(record: Record<string, unknown>): VisitorPlotAction | undefined {
  const kind = record.kind;
  const fields =
    typeof kind === "string" && Object.hasOwn(PLOT_ACTION_FIELDS, kind)
      ? PLOT_ACTION_FIELDS[kind as VisitorPlotAction["kind"]]
      : undefined;
  if (
    !fields ||
    Object.keys(record).length !== fields.length + 1 ||
    !fields.every((field) => plotField(field, record[field]))
  )
    return undefined;
  return Object.fromEntries(
    ["kind", ...fields].map((field) => [
      field,
      field === "uses" ? [...(record.uses as string[])] : record[field],
    ]),
  ) as VisitorPlotAction;
}

/** Plot actions share `visitor.commons` with the commons actions; their kinds start `plot-`. */
export function isVisitorPlotAction(action: VisitorCommonsAction): action is VisitorPlotAction {
  return Object.hasOwn(PLOT_ACTION_FIELDS, action.kind);
}

/** Every action `visitor.commons` carries: commons, plot and trade actions. */
export type VisitorCommonsAction = CommonsAction | VisitorPlotAction | VisitorTradeAction;

const TRADE_KINDS: readonly unknown[] = ["food", "water"];
const TRADE_ACTION_FIELDS: Readonly<Record<VisitorTradeAction["kind"], readonly string[]>> = {
  "trade-offer": ["to", "give", "giveQuantity", "want", "wantQuantity"],
  "trade-accept": ["tradeId"],
  "trade-decline": ["tradeId"],
  "trade-withdraw": ["tradeId"],
};

/** Trade actions share `visitor.commons` too; their kinds start `trade-`. */
export function isVisitorTradeAction(action: VisitorCommonsAction): action is VisitorTradeAction {
  return Object.hasOwn(TRADE_ACTION_FIELDS, action.kind);
}

function decodeTradeAction(record: Record<string, unknown>): VisitorTradeAction | undefined {
  const kind = record.kind;
  const fields =
    typeof kind === "string" && Object.hasOwn(TRADE_ACTION_FIELDS, kind)
      ? TRADE_ACTION_FIELDS[kind as VisitorTradeAction["kind"]]
      : undefined;
  if (
    !fields ||
    Object.keys(record).length !== fields.length + 1 ||
    !fields.every((field) =>
      field.endsWith("Quantity")
        ? Number.isSafeInteger(record[field])
        : field === "give" || field === "want"
          ? TRADE_KINDS.includes(record[field])
          : typeof record[field] === "string",
    )
  )
    return undefined;
  return Object.fromEntries(
    ["kind", ...fields].map((field) => [field, record[field]]),
  ) as VisitorTradeAction;
}

function decodeCommons(value: unknown): VisitorCommonsAction {
  if (value && typeof value === "object" && !Array.isArray(value) && "kind" in value) {
    const plot = decodePlotAction(value as Record<string, unknown>);
    if (plot) return plot;
    const trade = decodeTradeAction(value as Record<string, unknown>);
    if (trade) return trade;
  }
  if (value && typeof value === "object" && !Array.isArray(value) && "kind" in value) {
    const record = value as Record<string, unknown>;
    const kind = record.kind;
    const fields =
      typeof kind === "string" && Object.hasOwn(COMMONS_ACTION_FIELDS, kind)
        ? COMMONS_ACTION_FIELDS[kind as CommonsAction["kind"]]
        : undefined;
    const admit = kind === "access" && "admit" in record;
    if (
      fields &&
      Object.keys(record).length === fields.length + (admit ? 2 : 1) &&
      fields.every((field) => typeof record[field] === "string") &&
      (kind !== "access" || record.entry === "open" || record.entry === "invited") &&
      (kind !== "vote" || record.choice === "yes" || record.choice === "no") &&
      (!admit || isStringArray(record.admit))
    )
      return Object.fromEntries(
        ["kind", ...fields, ...(admit ? ["admit"] : [])].map((field) => [
          field,
          field === "admit" ? [...(record.admit as string[])] : record[field],
        ]),
      ) as CommonsAction;
  }
  throw new ContractDecodeError("command.payload.action", "expected a commons action");
}

const COMMONS_FACT_FIELDS: Readonly<Record<CommonsFact["action"], readonly string[]>> = {
  claim: ["spaceId"],
  build: ["spaceId", "fromSpaceId", "exit", "returnExit", "name", "description"],
  describe: ["spaceId", "name", "description"],
  share: ["spaceId", "sharedWith"],
  access: ["spaceId", "entry", "admitted"],
  make: ["objectId", "recipeId", "spaceId", "name", "description", "consumed"],
  name: ["objectId", "name", "description"],
  propose: ["proposalId", "settingId", "optionId"],
  vote: ["proposalId", "choice", "outcome", "settingId", "optionId"],
};

const COMMONS_CHOICES: readonly unknown[] = ["yes", "no"];
const COMMONS_OUTCOMES: readonly unknown[] = ["open", "passed", "failed"];

const PLOT_FACT_FIELDS: Readonly<Record<VisitorPlotFact["action"], readonly string[]>> = {
  "plot-claim": ["plotId"],
  "plot-allow": ["plotId", "helperPersonaId", "uses"],
  "plot-water": ["plotId", "plantId", "fromObjectId", "quantity", "wetness", "growth"],
  "plot-harvest": ["plotId", "plantId", "toObjectId", "quantity"],
  "plot-clear": ["plotId", "plantId", "growth"],
  "plot-plant": ["plotId", "plantId", "growth"],
  "plot-fill": ["plotId", "fromObjectId", "toObjectId", "quantity"],
};

/** The bigint fields of a plot fact's `growth.integrated` payload. */
const GROWTH_BIGINTS = ["growingMs", "wetnessRemainder", "integratedAt"] as const;

/**
 * A visitor fact as its `visitor.commons` payload records it: journal payloads hold no bigint, so a
 * watering's, clearing's or planting's `growth` carries its bigint fields as decimal strings. `replayCommons`
 * restores them.
 */
export function recordedVisitorFact(
  fact: CommonsFact | VisitorPlotFact | VisitorTradeFact,
): CommonsFact | VisitorPlotFact | VisitorTradeFact | Record<string, unknown> {
  if (!("growth" in fact) || fact.growth === null) return fact;
  const growth: Record<string, unknown> = { ...fact.growth };
  for (const field of GROWTH_BIGINTS) growth[field] = String(growth[field]);
  return { ...fact, growth };
}

function restoredGrowth(growth: Record<string, unknown>): Record<string, unknown> | undefined {
  const restored: Record<string, unknown> = { ...growth };
  for (const field of GROWTH_BIGINTS) {
    const value = growth[field];
    if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) return undefined;
    restored[field] = BigInt(value);
  }
  return restored;
}

function plotFact(record: Record<string, unknown>): VisitorPlotFact | undefined {
  const action = record.action;
  const fields =
    typeof action === "string" && Object.hasOwn(PLOT_FACT_FIELDS, action)
      ? PLOT_FACT_FIELDS[action as VisitorPlotFact["action"]]
      : undefined;
  // A harvest names the seed it yielded only when it yielded some.
  const seeds = action === "plot-harvest" && "seeds" in record;
  if (
    fields &&
    typeof record.personaId === "string" &&
    Object.keys(record).length === fields.length + (seeds ? 3 : 2) &&
    (!seeds || Number.isSafeInteger(record.seeds)) &&
    fields.every((field) =>
      field === "growth"
        ? record.growth === null ||
          (typeof record.growth === "object" &&
            !Array.isArray(record.growth) &&
            Object.getPrototypeOf(record.growth) === Object.prototype)
        : field === "wetness"
          ? Number.isSafeInteger(record.wetness)
          : plotField(field, record[field]),
    )
  ) {
    if (!fields.includes("growth") || record.growth === null) return record as VisitorPlotFact;
    const growth = restoredGrowth(record.growth as Record<string, unknown>);
    return growth && ({ ...record, growth } as unknown as VisitorPlotFact);
  }
  return undefined;
}

function commonsFact(value: unknown): CommonsFact | VisitorPlotFact | VisitorTradeFact {
  const trade = parseVisitorTradeFact(value);
  if (trade) return trade;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const plot = plotFact(record);
    if (plot) return plot;
    const action = record.action;
    const fields =
      typeof action === "string" && Object.hasOwn(COMMONS_FACT_FIELDS, action)
        ? COMMONS_FACT_FIELDS[action as CommonsFact["action"]]
        : undefined;
    if (
      fields &&
      typeof record.personaId === "string" &&
      Object.keys(record).length === fields.length + 2 &&
      fields.every((field) =>
        field === "admitted"
          ? isStringArray(record[field])
          : field === "consumed"
            ? Array.isArray(record[field]) &&
              (record[field] as unknown[]).every(
                (entry) =>
                  entry !== null &&
                  typeof entry === "object" &&
                  Object.keys(entry).length === 2 &&
                  typeof (entry as { material?: unknown }).material === "string" &&
                  Number.isSafeInteger((entry as { quantity?: unknown }).quantity),
              )
            : typeof record[field] === "string" &&
              (field !== "choice" || COMMONS_CHOICES.includes(record[field])) &&
              (field !== "outcome" || COMMONS_OUTCOMES.includes(record[field])),
      )
    )
      return record as CommonsFact;
  }
  throw new PartitionStateIntegrityError("malformed-document");
}

/**
 * Apply one recorded `visitor.commons` fact: the commons change, or for a plot fact the world
 * change, and the revision it took.
 */
export function replayCommons(state: WorldState, payload: unknown): WorldState {
  const event = (payload ?? {}) as { revision?: unknown; simulationTime?: unknown; fact?: unknown };
  if (
    typeof event.revision !== "string" ||
    typeof event.simulationTime !== "string" ||
    !/^(0|[1-9][0-9]*)$/.test(event.simulationTime) ||
    event.revision !== (state.revision + 1n).toString() ||
    BigInt(event.simulationTime) < state.simulationTime
  )
    throw new PartitionStateIntegrityError("revision-mismatch");
  const fact = commonsFact(event.fact);
  const simulationTime = BigInt(event.simulationTime) as WorldState["simulationTime"];
  try {
    // A plot fact applies at its recorded time, as it was decided: the live clock may have moved
    // past the last journaled event without one of its own.
    const applied = Object.hasOwn(PLOT_FACT_FIELDS, fact.action)
      ? applyVisitorPlotFact(
          createWorldState({ ...state, simulationTime }),
          fact as VisitorPlotFact,
        )
      : fact.action.startsWith("trade-")
        ? applyVisitorTradeFact(
            createWorldState({ ...state, simulationTime }),
            fact as VisitorTradeFact,
          )
        : { ...state, commons: applyCommonsFact(state.commons, fact as CommonsFact) };
    return createWorldState({
      ...applied,
      revision: state.revision + 1n,
      simulationTime,
    });
  } catch (error) {
    if (error instanceof DomainValidationError)
      throw new PartitionStateIntegrityError("malformed-document");
    throw error;
  }
}

/** A media desk item id: a lowercase UUID. */
export const MEDIA_ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** Only the authenticated persona may act. The journal also checks current membership under lock. */
export function visitorAction(
  request: WorldCommandRequest,
  installed?: InstalledVisitorPolicy,
): (
  anchor: SpaceId | null,
  context?: { state: WorldState; senses: VisitorSenses },
) => ReturnType<typeof decideVisitorAction> & {
  readonly sense?: ReturnType<typeof decodeSense>;
  readonly confirmCommandId?: string;
  readonly referee?: {
    readonly action: string;
    readonly toolId?: import("@clockgrove/contracts").ObjectId;
    readonly targetId?: import("@clockgrove/contracts").ObjectId;
  };
  readonly objectUse?: Parameters<typeof decideVisitorUse>[3];
  readonly action?: ReturnType<typeof decodeLocalAction>;
  readonly speech?: Speech;
  readonly commons?: VisitorCommonsAction;
  readonly play?: { readonly target: string };
  /** The media desk item, which the player passed, to bring into their hands. */
  readonly bring?: { readonly item: string };
  /** The deleted thing to take out of the world, from wherever its bringer or owner is. */
  readonly withdraw?: { readonly thing: ObjectId };
} {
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
  if (
    typeof payload === "object" &&
    payload !== null &&
    !Array.isArray(payload) &&
    "schemaVersion" in payload &&
    payload.schemaVersion === 1
  ) {
    if (
      command.type === VISITOR_SENSE &&
      "action" in payload &&
      Object.keys(payload).length === 2
    ) {
      const sense = decodeSense(payload.action);
      return (anchor) =>
        anchor === null
          ? { ok: false, code: "not-joined", reason: "Join as a visitor first." }
          : { ok: true, spaceId: anchor, transition: null, sense };
    }
    if (
      command.type === VISITOR_COMMONS &&
      "action" in payload &&
      Object.keys(payload).length === 2
    ) {
      const commons = decodeCommons(payload.action);
      return (anchor) =>
        anchor === null
          ? { ok: false, code: "not-joined", reason: "Join as a visitor first." }
          : { ok: true, spaceId: anchor, transition: null, commons };
    }
    const kind = speechKind(command.type);
    if (
      kind &&
      "text" in payload &&
      validSpeechText(payload.text) &&
      Object.keys(payload).length ===
        (kind === "whisper" || command.type === VISITOR_ANSWER ? 3 : 2)
    ) {
      const speech: Speech = {
        kind,
        text: payload.text,
        ...(kind === "whisper"
          ? speechRecipient("recipient" in payload ? payload.recipient : undefined)
          : {}),
        ...(command.type === VISITOR_ANSWER && {
          speakerActorId: decodeOpaqueId(
            "actorId" in payload ? payload.actorId : undefined,
            "ObjectId",
          ),
        }),
      };
      return (anchor) =>
        anchor === null
          ? { ok: false, code: "not-joined", reason: "Join as a visitor first." }
          : { ok: true, spaceId: anchor, transition: null, speech };
    }
    if (
      command.type === VISITOR_PLAY &&
      Object.keys(payload).length === 2 &&
      "target" in payload &&
      validSpeechText(payload.target)
    ) {
      const play = { target: payload.target };
      return (anchor) =>
        anchor === null
          ? { ok: false, code: "not-joined", reason: "Join as a visitor first." }
          : { ok: true, spaceId: anchor, transition: null, play };
    }
    if (
      command.type === VISITOR_BRING &&
      Object.keys(payload).length === 2 &&
      "item" in payload &&
      typeof payload.item === "string" &&
      MEDIA_ITEM_ID.test(payload.item)
    ) {
      const bring = { item: payload.item };
      return (anchor) =>
        anchor === null
          ? { ok: false, code: "not-joined", reason: "Join as a visitor first." }
          : { ok: true, spaceId: anchor, transition: null, bring };
    }
    if (
      command.type === VISITOR_WITHDRAW &&
      Object.keys(payload).length === 2 &&
      "thing" in payload
    ) {
      const withdraw = { thing: decodeOpaqueId(payload.thing, "ObjectId") };
      // Deleting takes no place in the world: a bringer who left can still do it.
      const entry = decodeOpaqueId(installed.policy.entrySpaceId, "SpaceId");
      return (anchor) => ({ ok: true, spaceId: anchor ?? entry, transition: null, withdraw });
    }
    const confirmation =
      (command.type === VISITOR_REFEREE || command.type === VISITOR_USE) &&
      "confirmCommandId" in payload
        ? { confirmCommandId: decodeOpaqueId(payload.confirmCommandId, "CommandId") }
        : undefined;
    if (
      command.type === VISITOR_REFEREE &&
      Object.keys(payload).every((key) =>
        ["schemaVersion", "action", "toolId", "targetId", "confirmCommandId"].includes(key),
      ) &&
      "action" in payload &&
      validSpeechText(payload.action)
    ) {
      const referee = {
        action: payload.action,
        ...("toolId" in payload && { toolId: decodeOpaqueId(payload.toolId, "ObjectId") }),
        ...("targetId" in payload && { targetId: decodeOpaqueId(payload.targetId, "ObjectId") }),
      };
      return (anchor) =>
        anchor === null
          ? { ok: false, code: "not-joined", reason: "Join as a visitor first." }
          : { ok: true, spaceId: anchor, transition: null, referee, ...confirmation };
    }
    if (
      command.type === VISITOR_USE &&
      Object.keys(payload).length === (confirmation ? 5 : 4) &&
      "toolId" in payload &&
      "targetId" in payload &&
      "use" in payload &&
      typeof payload.use === "string"
    ) {
      const objectUse = {
        toolId: decodeOpaqueId(payload.toolId, "ObjectId"),
        targetId: decodeOpaqueId(payload.targetId, "ObjectId"),
        use: payload.use,
      };
      return (anchor) =>
        anchor === null
          ? { ok: false as const, code: "not-joined" as const, reason: "Join as a visitor first." }
          : { ok: true as const, spaceId: anchor, transition: null, objectUse, ...confirmation };
    }
    if (
      command.type === "visitor.mobility" &&
      installed.spaceDefinitions &&
      "action" in payload &&
      Object.keys(payload).length === 2
    ) {
      const action = decodeLocalAction(payload.action);
      return (anchor: SpaceId | null) =>
        anchor === null
          ? { ok: false as const, code: "not-joined" as const, reason: "Join as a visitor first." }
          : { ok: true as const, spaceId: anchor, transition: null, action };
    }
    // A resumed visitor is judged against the same commons overlay as their moves, so a built
    // room they entered (a lot the pack still declares closed) remains a place to resume in.
    if (command.type === "visitor.join" && Object.keys(payload).length === 1)
      return (anchor: SpaceId | null, context) =>
        decideVisitorAction(
          context
            ? commonsVisitorMap(
                installed.policy,
                context.state.commons,
                inputs.personaId!,
                context.state.simulationTime,
                anchor ?? undefined,
              )
            : installed.policy,
          anchor,
          { kind: "join" },
        );
    if (command.type === "visitor.leave" && Object.keys(payload).length === 1)
      return (anchor) => decideVisitorAction(installed.policy, anchor, { kind: "leave" });
    if (
      command.type === "visitor.move" &&
      Object.keys(payload).length === 2 &&
      "exit" in payload &&
      typeof payload.exit === "string"
    ) {
      const exit = payload.exit;
      return (anchor, context) =>
        decideVisitorAction(
          context
            ? commonsVisitorMap(
                installed.policy,
                context.state.commons,
                inputs.personaId!,
                context.state.simulationTime,
                anchor ?? undefined,
              )
            : installed.policy,
          anchor,
          { kind: "move", exit },
          context && { ...context, personaId: inputs.personaId! },
        );
    }
  }
  throw new ContractDecodeError("command.payload", "expected a visitor action");
}

type WitnessedVisit = VisitorTransition & {
  readonly arrivals: readonly string[];
  readonly departures: readonly string[];
};

export function witnessedVisit(transition: VisitorTransition, state: WorldState): WitnessedVisit {
  if (transition.kind === "left")
    return {
      ...transition,
      arrivals: [],
      departures: visitorWitnesses(state, transition.spaceId).arrivals,
    };
  return {
    ...transition,
    ...visitorWitnesses(
      state,
      transition.spaceId,
      transition.kind === "moved" ? transition.fromSpaceId : undefined,
    ),
  };
}

function visitorWitnesses(state: WorldState, spaceId: SpaceId, fromSpaceId?: SpaceId) {
  const arrivals: string[] = [];
  const departures: string[] = [];
  for (const actor of state.entities) {
    if (!actor.conversationMode || (actor.lifecycle && actor.lifecycle.status !== "active"))
      continue;
    if (actor.spaceId === spaceId) arrivals.push(actor.objectId);
    if (fromSpaceId && actor.spaceId === fromSpaceId) departures.push(actor.objectId);
  }
  return { arrivals: arrivals.sort(), departures: departures.sort() };
}

/** Whether `actorId` is a character a visitor in `spaceId` can address now. */
export function characterPresent(state: WorldState, spaceId: SpaceId, actorId: string) {
  return visitorWitnesses(state, spaceId).arrivals.includes(actorId);
}

interface VisitorSpeech extends Speech {
  readonly recipientPrincipalId?: PrincipalId;
  readonly recipientWorldMembershipId?: WorldMembershipId;
  readonly spaceId: SpaceId;
  readonly witnesses: readonly string[];
  /** A character whisper's recipient that the installed policy kept from hearing it in full. */
  readonly recipientUnheard?: true;
}

export function witnessedSpeech(
  speech: Speech,
  spaceId: SpaceId,
  state: WorldState,
  speaker: WorldPersonaId,
  policy: WorldPerceptionPolicy | undefined,
): VisitorSpeech {
  const { recipientActorId, speakerActorId } = speech;
  if (speech.kind === "whisper" && recipientActorId === undefined)
    return { ...speech, spaceId, witnesses: [] };
  // Onlookers of a whisper to a character see it happen, as they would see an emote.
  const local = visitorWitnesses(state, spaceId).arrivals.filter(
    (id) => id !== recipientActorId && id !== speakerActorId,
  );
  if (!policy) return { ...speech, spaceId, witnesses: local };
  const audience =
    speakerActorId === undefined
      ? resolveVisitorSpeechAudience(
          state,
          spaceId,
          speaker,
          speech.kind === "say" ? "sound" : "sight",
          policy.policy,
        )
      : resolveResidentSpeechAudience(state, spaceId, speakerActorId, policy.policy);
  const declared = new Set(policy.actors);
  const witnesses = local.filter((id) => declared.has(id) && audience.has(id));
  // A recipient the installed policy keeps from hearing in full (occluded, denied or reduced) catches no
  // words. The journal records that, and the recipient among the witnesses when it sees the whisper.
  if (
    recipientActorId === undefined ||
    resolveVisitorSpeechAudience(state, spaceId, speaker, "sound", policy.policy).has(
      recipientActorId,
    )
  )
    return { ...speech, spaceId, witnesses };
  if (declared.has(recipientActorId) && audience.has(recipientActorId))
    witnesses.push(recipientActorId);
  return { ...speech, spaceId, witnesses: witnesses.sort(), recipientUnheard: true };
}

export function decodeVisitorSpeech(event: unknown): VisitorSpeech {
  if (!event || typeof event !== "object" || !("payload" in event) || !("payloadHash" in event))
    throw new PartitionStateIntegrityError("malformed-document");
  const { payload, payloadHash } = event;
  if (
    !payload ||
    typeof payload !== "object" ||
    !("kind" in payload) ||
    !("text" in payload) ||
    !validSpeechText(payload.text) ||
    !("spaceId" in payload) ||
    !("witnesses" in payload) ||
    computePayloadHash(payload) !== payloadHash
  )
    throw new PartitionStateIntegrityError("malformed-document");
  const spaceId = decodeOpaqueId(payload.spaceId, "SpaceId");
  const witnesses = witnessIds(payload.witnesses);
  const { kind, text } = payload;
  if ((kind === "say" || kind === "emote") && Object.keys(payload).length === 4)
    return { kind, text, spaceId, witnesses };
  if (kind === "say" && "speakerActorId" in payload && Object.keys(payload).length === 5)
    return {
      kind,
      text,
      spaceId,
      witnesses,
      speakerActorId: decodeOpaqueId(payload.speakerActorId, "ObjectId"),
    };
  const unheard = "recipientUnheard" in payload;
  if (
    kind === "whisper" &&
    "recipientActorId" in payload &&
    (!unheard || payload.recipientUnheard === true) &&
    Object.keys(payload).length === (unheard ? 6 : 5)
  )
    return {
      kind,
      text,
      spaceId,
      witnesses,
      recipientActorId: decodeOpaqueId(payload.recipientActorId, "ObjectId"),
      ...(unheard && { recipientUnheard: true as const }),
    };
  if (
    kind === "whisper" &&
    witnesses.length === 0 &&
    "recipientPersonaId" in payload &&
    "recipientPrincipalId" in payload &&
    "recipientWorldMembershipId" in payload &&
    Object.keys(payload).length === 7
  )
    return {
      kind,
      text,
      spaceId,
      witnesses,
      recipientPersonaId: decodeOpaqueId(payload.recipientPersonaId, "WorldPersonaId"),
      recipientPrincipalId: decodeOpaqueId(payload.recipientPrincipalId, "PrincipalId"),
      recipientWorldMembershipId: decodeOpaqueId(
        payload.recipientWorldMembershipId,
        "WorldMembershipId",
      ),
    };
  throw new PartitionStateIntegrityError("malformed-document");
}

/** Command and inspection surfaces never carry the words, recipient or witnesses. */
export function speechReceipt(event: StoredEvent): StoredEvent {
  const payload = { kind: decodeVisitorSpeech(event).kind };
  return { ...event, payload, payloadHash: computePayloadHash(payload) };
}

export type VisitorMediaPayload = VisitorMediaFact & { readonly spaceId: SpaceId };

export function decodeVisitorMedia(event: unknown): VisitorMediaPayload {
  if (!event || typeof event !== "object" || !("payload" in event) || !("payloadHash" in event))
    throw new PartitionStateIntegrityError("malformed-document");
  const { payload, payloadHash } = event;
  if (
    !payload ||
    typeof payload !== "object" ||
    !("objectId" in payload) ||
    !("spaceId" in payload) ||
    !("kind" in payload) ||
    (payload.kind !== "recording" && payload.kind !== "photograph" && payload.kind !== "film")
  )
    throw new PartitionStateIntegrityError("malformed-document");
  // A brought thing's play names its desk item, never its words.
  if ("mediaId" in payload) {
    if (
      typeof payload.mediaId !== "string" ||
      !MEDIA_ITEM_ID.test(payload.mediaId) ||
      Object.keys(payload).length !== 4 ||
      computePayloadHash(payload) !== payloadHash
    )
      throw new PartitionStateIntegrityError("malformed-document");
    return {
      objectId: decodeOpaqueId(payload.objectId, "ObjectId"),
      spaceId: decodeOpaqueId(payload.spaceId, "SpaceId"),
      kind: payload.kind,
      mediaId: payload.mediaId,
    };
  }
  if (
    !("text" in payload) ||
    typeof payload.text !== "string" ||
    payload.text.trim() === "" ||
    payload.text.length > 4000 ||
    Object.keys(payload).length !== ("assetId" in payload ? 5 : 4) ||
    ("assetId" in payload && typeof payload.assetId !== "string") ||
    computePayloadHash(payload) !== payloadHash
  )
    throw new PartitionStateIntegrityError("malformed-document");
  const { kind, text } = payload;
  return {
    objectId: decodeOpaqueId(payload.objectId, "ObjectId"),
    spaceId: decodeOpaqueId(payload.spaceId, "SpaceId"),
    kind,
    text,
    ...("assetId" in payload && { assetId: payload.assetId as string }),
  };
}

/** Command and inspection surfaces carry only what kind of medium was played. */
export function mediaReceipt(event: StoredEvent): StoredEvent {
  const payload = { kind: decodeVisitorMedia(event).kind };
  return { ...event, payload, payloadHash: computePayloadHash(payload) };
}

function witnessIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new PartitionStateIntegrityError("malformed-document");
  return value.map((id) => decodeOpaqueId(id, "ObjectId"));
}

export function decodeVisitorTransition(event: unknown): WitnessedVisit {
  if (typeof event !== "object" || !event || !("payload" in event) || !("payloadHash" in event))
    throw new PartitionStateIntegrityError("malformed-document");
  const { payload, payloadHash } = event;
  if (
    typeof payload !== "object" ||
    !payload ||
    !("kind" in payload) ||
    !("spaceId" in payload) ||
    !("arrivals" in payload) ||
    !("departures" in payload) ||
    computePayloadHash(payload) !== payloadHash
  )
    throw new PartitionStateIntegrityError("malformed-document");
  const spaceId = decodeOpaqueId(payload.spaceId, "SpaceId");
  const arrivals = witnessIds(payload.arrivals);
  const departures = witnessIds(payload.departures);
  if (payload.kind === "joined" && departures.length === 0)
    return { kind: "joined", spaceId, arrivals, departures };
  if (payload.kind === "left" && arrivals.length === 0 && Object.keys(payload).length === 4)
    return { kind: "left", spaceId, arrivals, departures };
  if (
    payload.kind === "moved" &&
    "exit" in payload &&
    typeof payload.exit === "string" &&
    "fromSpaceId" in payload
  )
    return {
      kind: "moved",
      arrivals,
      departures,
      spaceId,
      exit: payload.exit,
      fromSpaceId: decodeOpaqueId(payload.fromSpaceId, "SpaceId"),
      ...("laden" in payload && payload.laden === true && { laden: true as const }),
    };
  throw new PartitionStateIntegrityError("malformed-document");
}

export function foldVisitorTransition(anchor: SpaceId | null, event: unknown): SpaceId | null {
  const next = replayVisitorTransition(anchor, decodeVisitorTransition(event));
  if (!next.ok) throw new PartitionStateIntegrityError("malformed-document");
  return next.spaceId;
}
