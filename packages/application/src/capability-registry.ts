import { decodeCapturedWeatherRead, MAX_FIELD_GUIDE_RECIPIENTS } from "@clockgrove/contracts";
import {
  CONTAINMENT_PAYLOAD_SCHEMAS,
  holderSchema,
  PLOT_USES,
  TRADE_PAYLOAD_SCHEMAS,
} from "@clockgrove/domain";
import type { CapabilityValue } from "./capabilities.js";

/**
 * The typed capability registry (Wave 5 RW-0506). A capability is a named, schema-checked thing an
 * actor may propose; a grant is what one actor holds of the registry for one turn. A proposal is
 * intent only: it never executes here, and it can never exceed its grant. Contract:
 * `docs/protocols/capabilities.md`.
 */
export type CapabilityEffect =
  | "read"
  | "world_command"
  /** Writes only the actor's own attention or cognition: never the world or an external system. */
  | "actor-write"
  | "world-write"
  | "external-write"
  | "destructive"
  | "network"
  | "cost";

export interface CapabilityUseContext {
  readonly destination?: string;
  readonly estimatedCostMicrousd?: number;
  readonly spentMicrousd?: number;
}

export interface CapabilityDefinition {
  readonly name: string;
  readonly description: string;
  /** Canonical bounded schema metadata; never an instruction or execution authority. */
  readonly inputSchema?: unknown;
  readonly effect: CapabilityEffect;
  /** For remote tools, reviewed binding policy supplies authority instead of a default grant. */
  readonly remoteMcp?: {
    readonly installationId: string;
    readonly candidateId: string;
    readonly protocolVersion: string;
    readonly schemaHash: string;
  };
  /** The runtime grant for default internal admission; remote definitions have no default grant. */
  readonly requiredRuntimeGrant: string;
  /** Checks and normalizes an input; throws `CapabilityInputError` for any other shape. */
  parse(input: unknown): CapabilityValue;
}

export class CapabilityInputError extends Error {}

/** What an actor holds of one capability: how many calls a turn, and for a world command, which types. */
export interface CapabilityGrant {
  readonly capability: string;
  readonly callsPerTurn: number;
  readonly commandTypes?: readonly string[];
  readonly commandActorId?: string;
  /** Trusted composition supplies this additional narrowing check for remote grants. */
  readonly check?: (
    input: CapabilityValue,
    context: CapabilityUseContext,
  ) => CapabilityRefusal | undefined;
  readonly active?: () => boolean;
}

export type CapabilityRefusal =
  | "unknown_capability"
  | "not_granted"
  | "revoked"
  | "budget_exhausted"
  | "command_type_not_granted"
  | "invalid_input"
  | "constraint_refused";

export type CapabilityDecision =
  | Readonly<{ accepted: true; definition: CapabilityDefinition; input: CapabilityValue }>
  | Readonly<{ accepted: false; code: CapabilityRefusal }>;

export class CapabilityRegistry {
  private readonly definitions: ReadonlyMap<string, CapabilityDefinition>;
  constructor(definitions: readonly CapabilityDefinition[]) {
    this.definitions = new Map(definitions.map((definition) => [definition.name, definition]));
  }
  get(name: string): CapabilityDefinition | undefined {
    return this.definitions.get(name);
  }
  names(): readonly string[] {
    return [...this.definitions.keys()].sort();
  }

  /**
   * The grants a member's runtime grants allow an actor: one per registered capability whose
   * required grant the member holds, with the default budget. Nothing is granted by name alone.
   * `world.command` is granted only for the world's own declaration (issue 359): its commands and
   * per-turn budget. A scoped declaration requires the matching trusted actor identity.
   */
  grantsFor(
    runtimeGrants: readonly string[],
    actorCommands?: ActorCommandPolicy,
    actorId?: string,
  ): CapabilityGrants {
    const held = new Set(runtimeGrants);
    const declared: CapabilityGrant[] =
      actorCommands === undefined ||
      (actorCommands.actorId !== undefined && actorCommands.actorId !== actorId)
        ? []
        : [
            {
              capability: "world.command",
              callsPerTurn: actorCommands.callsPerTurn,
              commandTypes: [...actorCommands.commands],
              ...(actorCommands.actorId === undefined
                ? {}
                : { commandActorId: actorCommands.actorId }),
            },
          ];
    return new CapabilityGrants(
      this,
      [...DEFAULT_GRANTS, ...declared].filter((grant) => {
        const definition = this.definitions.get(grant.capability);
        return definition !== undefined && held.has(definition.requiredRuntimeGrant);
      }),
      new Set(),
    );
  }
}

/**
 * A world's declaration of the commands its actors may propose on their own, and how many a turn:
 * the pack's `clockgrove.actor-command-policy` (issue 359).
 */
export interface ActorCommandPolicy {
  readonly actorId?: string;
  readonly commands: readonly string[];
  readonly callsPerTurn: number;
}

export const ACTOR_COMMAND_POLICY_TYPE = "clockgrove.actor-command-policy";

/** A runtime grant for posting ingestion requests, not an actor capability. */
export const WORLD_INGEST_GRANT = "runtime:world-ingest";

/**
 * The actor-command declaration among a pack's decoded policies, or undefined when it has none.
 * The world-pack SDK validated it at install; a malformed one here refuses rather than grants.
 */
export function actorCommandPolicyOf(policies: readonly unknown[]): ActorCommandPolicy | undefined {
  const found = policies.filter(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      (value as { type?: unknown }).type === ACTOR_COMMAND_POLICY_TYPE,
  ) as { actorId?: unknown; commands?: unknown; callsPerTurn?: unknown }[];
  if (found.length === 0) return undefined;
  const [policy] = found;
  const { actorId, commands, callsPerTurn } = policy ?? {};
  if (
    found.length > 1 ||
    (actorId !== undefined &&
      (typeof actorId !== "string" ||
        !/^[a-z][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/u.test(actorId))) ||
    !Array.isArray(commands) ||
    !commands.every((command) => typeof command === "string") ||
    callsPerTurn !== 1
  )
    throw new Error("installed actor command policy malformed");
  return {
    ...(actorId === undefined ? {} : { actorId }),
    commands: commands as string[],
    callsPerTurn: 1,
  };
}

/** One grant per capability and one call each. `world.command` comes only from the world. */
const DEFAULT_GRANTS: readonly CapabilityGrant[] = [
  { capability: "inspect", callsPerTurn: 1 },
  { capability: "why", callsPerTurn: 1 },
  { capability: "subscription.create", callsPerTurn: 1 },
  { capability: "subscription.revoke", callsPerTurn: 1 },
  { capability: "intention.schedule", callsPerTurn: 1 },
  { capability: "intention.cancel", callsPerTurn: 1 },
  { capability: "perception.list", callsPerTurn: 1 },
  { capability: "self.inspect", callsPerTurn: 1 },
  { capability: "document.write", callsPerTurn: 1 },
  { capability: "guide.share", callsPerTurn: 1 },
  { capability: "guide.read", callsPerTurn: 1 },
  { capability: "guide.revoke", callsPerTurn: 1 },
];

/** The capabilities an actor uses on its own attention (issue 322); the actor owner executes them. */
export const SELF_CAPABILITIES: ReadonlySet<string> = new Set([
  "subscription.create",
  "subscription.revoke",
  "intention.schedule",
  "intention.cancel",
  "perception.list",
  "self.inspect",
  "document.write",
  "guide.share",
  "guide.read",
  "guide.revoke",
]);

/** Decision (issue 322): an actor holds at most 4 standing subscriptions and intentions of its own. */
export const MAX_ACTOR_ACTIVATIONS = 4;
/** Decision (issue 322): an intention is due at most 30 days after the turn that scheduled it. */
export const MAX_INTENTION_DELAY_SECONDS = 2_592_000;

/** The grants one actor holds for a turn, with the capabilities revoked since. Immutable. */
export class CapabilityGrants {
  constructor(
    private readonly registry: CapabilityRegistry,
    readonly grants: readonly CapabilityGrant[],
    private readonly revoked: ReadonlySet<string>,
  ) {}

  revoke(capability: string): CapabilityGrants {
    return new CapabilityGrants(this.registry, this.grants, new Set([...this.revoked, capability]));
  }

  /** What the actor may be told it can propose: granted and not revoked. */
  available(): readonly string[] {
    return this.grants
      .filter((grant) => !this.revoked.has(grant.capability) && (grant.active?.() ?? true))
      .map((grant) => grant.capability);
  }

  availableDefinitions(): readonly CapabilityDefinition[] {
    return this.available().flatMap((name) => {
      const definition = this.registry.get(name);
      return definition === undefined ? [] : [definition];
    });
  }

  /**
   * Decides one proposal against the grants and the calls already made this turn. The input is
   * checked by the capability's own schema only after the grant allows it, and a world command's
   * type must be one the grant names.
   */
  authorize(
    proposal: { readonly capability: string; readonly input: unknown },
    callsMade: ReadonlyMap<string, number> = new Map(),
    context: CapabilityUseContext = {},
  ): CapabilityDecision {
    const definition = this.registry.get(proposal.capability);
    if (definition === undefined) return { accepted: false, code: "unknown_capability" };
    const grant = this.grants.find((candidate) => candidate.capability === definition.name);
    if (grant === undefined) return { accepted: false, code: "not_granted" };
    if (this.revoked.has(definition.name) || !(grant.active?.() ?? true))
      return { accepted: false, code: "revoked" };
    if ((callsMade.get(definition.name) ?? 0) >= grant.callsPerTurn)
      return { accepted: false, code: "budget_exhausted" };
    let input: CapabilityValue;
    try {
      input = definition.parse(proposal.input);
    } catch (error) {
      if (error instanceof CapabilityInputError) return { accepted: false, code: "invalid_input" };
      throw error;
    }
    if (
      definition.effect === "world_command" &&
      !(grant.commandTypes ?? []).includes((input as { type: string }).type)
    )
      return {
        accepted: false,
        code: grant.commandActorId === undefined ? "command_type_not_granted" : "not_granted",
      };
    const refusal = grant.check?.(input, context);
    if (refusal !== undefined) return { accepted: false, code: refusal };
    return { accepted: true, definition, input };
  }
}

function record(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    Object.keys(input).sort().join(",") !== [...keys].sort().join(",")
  )
    throw new CapabilityInputError("input shape refused");
  return input as Record<string, unknown>;
}

function bytes(value: unknown, min: number, max: number): string {
  if (typeof value !== "string") throw new CapabilityInputError("text refused");
  const length = new TextEncoder().encode(value).length;
  if (length < min || length > max || (min > 0 && value.trim() === ""))
    throw new CapabilityInputError("text refused");
  return value;
}

const NO_INPUT = { type: "object", properties: {}, additionalProperties: false } as const;
function exact(properties: Record<string, unknown>): unknown {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}
const WAKE_INPUT = { type: "string", minLength: 1, maxLength: 1024 } as const;

/**
 * Decision (issue 359): at most 4 object fields in an actor's `world.command`. The widest catalogue
 * payload this shape fits without naming an actor or a boundary has 3 (`resource.transfer`:
 * fromObjectId, toObjectId, kind), and one more leaves room for a pack command of the same kind with
 * one extra identifier. (`containment.transfer` has 3 too but no `quantity`, which the runtime always
 * adds, so it does not fit.)
 * `boundary.exchange` (5, naming the acting actor) stays out of reach.
 * `trade.offer` and `shop.pay` are parsed by their own schemas.
 */
const MAX_WORLD_COMMAND_FIELDS = 4;
/**
 * Decision (issue 359): a field name is lower camel case of at most 64 characters. The longest
 * catalogue field name is 15 (`fromContainerId`); 64 leaves pack names room and bounds the keys
 * an actor puts in a payload at 4 × 64 characters.
 */
const WORLD_COMMAND_FIELD_NAME = /^[a-z][A-Za-z]{0,63}$/u;

function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(value))
    throw new CapabilityInputError("identifier refused");
  return value;
}

function positiveInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new CapabilityInputError("positive integer refused");
  return value;
}

function guideActorIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FIELD_GUIDE_RECIPIENTS)
    throw new CapabilityInputError("audience refused");
  const ids = value.map(identifier);
  if (new Set(ids).size !== ids.length) throw new CapabilityInputError("duplicate actor refused");
  return ids;
}

const GUIDE_ACTORS_INPUT = {
  type: "array",
  items: { type: "string" },
  minItems: 1,
  maxItems: MAX_FIELD_GUIDE_RECIPIENTS,
  uniqueItems: true,
} as const;
const GUIDE_EDITION_INPUT = {
  documentId: { type: "string" },
  version: { type: "integer", minimum: 1 },
} as const;

/** The preview-only selector advertised after trusted composition establishes timeline kind. */
export const PREVIEW_INSPECT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    capturedWeather: {
      type: "object",
      properties: {
        adapterId: { type: "string" },
        sourceId: { type: "string" },
        observedAt: { type: "string" },
      },
      required: ["adapterId", "sourceId", "observedAt"],
      additionalProperties: false,
    },
  },
  additionalProperties: false,
};

/** Internal definitions; delivery.request is admitted only by the proactive producer. */
export const INTERNAL_CAPABILITIES: readonly CapabilityDefinition[] = [
  {
    name: "delivery.request",
    description: "Request governed private delivery of an authorized proactive actor reply.",
    effect: "external-write",
    requiredRuntimeGrant: "runtime:world-command",
    parse: (input) => {
      const value = record(input, ["urgency", "quietHoursBehavior"]);
      if (
        typeof value.urgency !== "string" ||
        !["normal", "urgent"].includes(value.urgency) ||
        typeof value.quietHoursBehavior !== "string" ||
        !["delay", "silent", "reject"].includes(value.quietHoursBehavior)
      )
        throw new CapabilityInputError("delivery intent refused");
      return {
        urgency: value.urgency,
        quietHoursBehavior: value.quietHoursBehavior,
      };
    },
  },
  {
    name: "inspect",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    description: "Read the authorized scene around the actor.",
    effect: "read",
    requiredRuntimeGrant: "runtime:world-observe",
    parse: (input) => {
      if (typeof input === "object" && input !== null && "capturedWeather" in input) {
        const source = record(input, ["capturedWeather"]);
        try {
          return { capturedWeather: decodeCapturedWeatherRead(source.capturedWeather) };
        } catch {
          throw new CapabilityInputError("Invalid capturedWeather selector");
        }
      }
      record(input, []);
      return {};
    },
  },
  {
    name: "why",
    inputSchema: {
      type: "object",
      properties: { commandId: { type: "string" } },
      required: ["commandId"],
      additionalProperties: false,
    },
    description: "Read the recorded explanation of one command.",
    effect: "read",
    requiredRuntimeGrant: "runtime:world-observe",
    parse: (input) => ({ commandId: identifier(record(input, ["commandId"]).commandId) }),
  },
  {
    name: "world.command",
    description: "Propose one typed world command; the ordinary validator decides it.",
    effect: "world_command",
    requiredRuntimeGrant: "runtime:world-command",
    // The command's type and its object fields (issue 359); the runtime adds the schema version
    // and the one unit an actor moves, so a proposal never sets a quantity.
    parse: (input) => {
      if (typeof input !== "object" || input === null || Array.isArray(input))
        throw new CapabilityInputError("input shape refused");
      const { type, ...fields } = input as Record<string, unknown>;
      if (type === "world.weather.set") {
        record(input, ["type", "rainIntensity"]);
        const rainIntensity = identifier(fields.rainIntensity);
        // Weather v2 takes basis points, encoded as canonical decimal text in actor proposals.
        if (!/^(0|[1-9][0-9]*)$/u.test(rainIntensity) || Number(rainIntensity) > 10_000)
          throw new CapabilityInputError("rain intensity refused");
        return { type, rainIntensity };
      }
      if (type === "social.promise-keep" || type === "social.promise-break") {
        record(input, ["type", "promiseId"]);
        return { type, promiseId: identifier(fields.promiseId) };
      }
      if (type === "social.promise") {
        record(input, ["type", "recipientId", "text", "deadline"]);
        const { text, deadline } = fields;
        if (
          typeof text !== "string" ||
          !text.length ||
          text.length > 512 ||
          text.trim() !== text ||
          text.includes("\u0000") ||
          !text.isWellFormed()
        )
          throw new CapabilityInputError("text refused");
        if (
          typeof deadline !== "string" ||
          !/^(0|[1-9][0-9]*)$/u.test(deadline) ||
          deadline.length > 19 ||
          BigInt(deadline) > (1n << 63n) - 1n
        )
          throw new CapabilityInputError("deadline refused");
        return { type, recipientId: identifier(fields.recipientId), text, deadline };
      }
      if (type === "social.wait") {
        record(input, ["type"]);
        return { type };
      }
      if (type === "social.refuse") {
        record(input, ["type", "guideId", "invitationId", "reason"]);
        const { reason } = fields;
        if (
          typeof reason !== "string" ||
          reason.length === 0 ||
          reason.length > 512 ||
          reason.includes("\u0000") ||
          reason.trim() !== reason
        )
          throw new CapabilityInputError("reason refused");
        return {
          type,
          guideId: identifier(fields.guideId),
          invitationId: identifier(fields.invitationId),
          reason,
        };
      }
      if (type === "social.teach") {
        const required = [
          "recipientId",
          "subjectId",
          "relation",
          "topic",
          "learningGoal",
          "evidence",
        ];
        const placed = Object.hasOwn(fields, "placeId");
        if (
          Object.keys(fields).length !== required.length + (placed ? 1 : 0) ||
          required.some((key) => !Object.hasOwn(fields, key))
        )
          throw new CapabilityInputError("input shape refused");
        const text = (value: unknown): string => {
          if (
            typeof value !== "string" ||
            value.length === 0 ||
            value.length > 512 ||
            value.trim() !== value
          )
            throw new CapabilityInputError("instruction refused");
          return value;
        };
        if (
          !Array.isArray(fields.evidence) ||
          fields.evidence.length === 0 ||
          fields.evidence.length > 32
        )
          throw new CapabilityInputError("evidence refused");
        return {
          type,
          recipientId: identifier(fields.recipientId),
          subjectId: identifier(fields.subjectId),
          relation: identifier(fields.relation),
          ...(placed ? { placeId: identifier(fields.placeId) } : {}),
          topic: text(fields.topic),
          learningGoal: text(fields.learningGoal),
          evidence: fields.evidence.map(text),
        };
      }
      if (type === "shop.pay") {
        const ids = ["actorId", "payeeId", "purseId", "tillId"];
        if (fields.purpose === "sale") ids.push("stockId", "receiveId");
        record(input, [
          "type",
          "purpose",
          ...ids,
          ...(fields.purpose === "sale" ? ["unitPrice"] : []),
        ]);
        for (const name of ids) identifier(fields[name]);
        const payment = CONTAINMENT_PAYLOAD_SCHEMAS[type].safeParse({
          schemaVersion: 1,
          quantity: 1,
          ...fields,
        });
        if (!payment.success) throw new CapabilityInputError("payment refused");
        return { type, ...fields } as CapabilityValue;
      }
      if (type === "delivery.act") {
        record(input, ["type", "actorId", "action"]);
        identifier(fields.actorId);
        if (!CONTAINMENT_PAYLOAD_SCHEMAS[type].safeParse({ schemaVersion: 1, ...fields }).success)
          throw new CapabilityInputError("delivery refused");
        return { type, ...fields } as CapabilityValue;
      }
      if (type === "trade.offer") {
        const to = Object.hasOwn(fields, "toPersonaId") ? "toPersonaId" : "toActorId";
        const stored = Object.hasOwn(fields, "receiveObjectId") ? ["receiveObjectId"] : [];
        record(input, ["type", "tradeId", "actorId", "give", "want", to, ...stored]);
        for (const name of ["tradeId", "actorId", to, ...stored]) identifier(fields[name]);
        const offer = TRADE_PAYLOAD_SCHEMAS[type].safeParse({ schemaVersion: 1, ...fields });
        if (!offer.success) throw new CapabilityInputError("offer refused");
        // Every field the schema passed is JSON as it came.
        return { type, ...fields } as CapabilityValue;
      }
      if (type === "object.allow") {
        record(input, ["type", "actorId", "objectId", "to", "allowed"]);
        const to = holderSchema.safeParse(fields.to);
        if (!to.success || typeof fields.allowed !== "boolean")
          throw new CapabilityInputError("consent refused");
        return {
          type,
          actorId: identifier(fields.actorId),
          objectId: identifier(fields.objectId),
          to: to.data,
          allowed: fields.allowed,
        };
      }
      if (type === "plot.grant") {
        record(input, ["type", "plotId", "actorId", "granteeActorId", "uses"]);
        const { uses } = fields;
        // Empty uses revoke the grant, as the command itself reads them.
        if (!Array.isArray(uses) || uses.length > PLOT_USES.length)
          throw new CapabilityInputError("uses refused");
        return {
          type,
          plotId: identifier(fields.plotId),
          actorId: identifier(fields.actorId),
          granteeActorId: identifier(fields.granteeActorId),
          uses: uses.map(identifier),
        };
      }
      const names = Object.keys(fields);
      if (
        names.length === 0 ||
        names.length > MAX_WORLD_COMMAND_FIELDS ||
        names.some(
          (name) =>
            !WORLD_COMMAND_FIELD_NAME.test(name) || name === "schemaVersion" || name === "quantity",
        )
      )
        throw new CapabilityInputError("input shape refused");
      return {
        type: identifier(type),
        ...Object.fromEntries(names.sort().map((name) => [name, identifier(fields[name])])),
      };
    },
  },
  {
    name: "subscription.create",
    inputSchema: exact({ eventType: { type: "string" }, input: WAKE_INPUT }),
    description: "Follow one journal event type: each such event wakes the actor with the input.",
    effect: "actor-write",
    requiredRuntimeGrant: "runtime:world-command",
    parse: (input) => {
      const value = record(input, ["eventType", "input"]);
      return { eventType: bytes(value.eventType, 1, 256), input: bytes(value.input, 1, 1024) };
    },
  },
  {
    name: "subscription.revoke",
    inputSchema: exact({ subscriptionId: { type: "string" } }),
    description: "Stop following events through one of the actor's own subscriptions.",
    effect: "actor-write",
    requiredRuntimeGrant: "runtime:world-command",
    parse: (input) => ({
      subscriptionId: identifier(record(input, ["subscriptionId"]).subscriptionId),
    }),
  },
  {
    name: "intention.schedule",
    inputSchema: exact({
      delaySeconds: { type: "integer", minimum: 1, maximum: MAX_INTENTION_DELAY_SECONDS },
      input: WAKE_INPUT,
    }),
    description: "Wake once, delaySeconds after this turn, with the input.",
    effect: "actor-write",
    requiredRuntimeGrant: "runtime:world-command",
    parse: (input) => {
      const value = record(input, ["delaySeconds", "input"]);
      const delay = value.delaySeconds;
      if (
        typeof delay !== "number" ||
        !Number.isSafeInteger(delay) ||
        delay < 1 ||
        delay > MAX_INTENTION_DELAY_SECONDS
      )
        throw new CapabilityInputError("delay refused");
      return { delaySeconds: delay, input: bytes(value.input, 1, 1024) };
    },
  },
  {
    name: "intention.cancel",
    inputSchema: exact({ intentionId: { type: "string" } }),
    description: "Cancel one of the actor's own intentions before it fires.",
    effect: "actor-write",
    requiredRuntimeGrant: "runtime:world-command",
    parse: (input) => ({ intentionId: identifier(record(input, ["intentionId"]).intentionId) }),
  },
  {
    name: "perception.list",
    inputSchema: NO_INPUT,
    description: "List the entities and routes the actor currently perceives.",
    effect: "read",
    requiredRuntimeGrant: "runtime:world-observe",
    parse: (input) => {
      record(input, []);
      return {};
    },
  },
  {
    name: "self.inspect",
    inputSchema: NO_INPUT,
    description: "Read the actor's own goals, remaining budgets and run state.",
    effect: "read",
    requiredRuntimeGrant: "runtime:world-observe",
    parse: (input) => {
      record(input, []);
      return {};
    },
  },
  {
    name: "guide.share",
    inputSchema: exact({
      ...GUIDE_EDITION_INPUT,
      audienceActorIds: GUIDE_ACTORS_INPUT,
      recipientActorIds: GUIDE_ACTORS_INPUT,
    }),
    description:
      "Propose sharing one exact field-guide edition with recipients within its declared audience.",
    effect: "actor-write",
    requiredRuntimeGrant: "runtime:world-command",
    parse: (input) => {
      const value = record(input, [
        "documentId",
        "version",
        "audienceActorIds",
        "recipientActorIds",
      ]);
      const audienceActorIds = guideActorIds(value.audienceActorIds);
      const recipientActorIds = guideActorIds(value.recipientActorIds);
      if (recipientActorIds.some((id) => !audienceActorIds.includes(id)))
        throw new CapabilityInputError("recipient outside declared audience");
      return {
        documentId: identifier(value.documentId),
        version: positiveInteger(value.version),
        audienceActorIds,
        recipientActorIds,
      };
    },
  },
  {
    name: "guide.read",
    inputSchema: {
      type: "object",
      properties: { ...GUIDE_EDITION_INPUT, citationOrdinal: { type: "integer", minimum: 1 } },
      required: ["documentId", "version"],
      additionalProperties: false,
    },
    description:
      "Read an authorized exact field-guide edition, or independently authorize one visible citation ordinal.",
    effect: "read",
    requiredRuntimeGrant: "runtime:world-observe",
    parse: (input) => {
      if (typeof input !== "object" || input === null || Array.isArray(input))
        throw new CapabilityInputError("input shape refused");
      const keys = Object.hasOwn(input, "citationOrdinal")
        ? ["documentId", "version", "citationOrdinal"]
        : ["documentId", "version"];
      const value = record(input, keys);
      return {
        documentId: identifier(value.documentId),
        version: positiveInteger(value.version),
        ...(Object.hasOwn(value, "citationOrdinal")
          ? { citationOrdinal: positiveInteger(value.citationOrdinal) }
          : {}),
      };
    },
  },
  {
    name: "guide.revoke",
    inputSchema: exact({ shareId: { type: "string" } }),
    description: "Withdraw future reads through one of the actor's own guide shares.",
    effect: "actor-write",
    requiredRuntimeGrant: "runtime:world-command",
    parse: (input) => ({ shareId: identifier(record(input, ["shareId"]).shareId) }),
  },
  {
    name: "document.write",
    inputSchema: exact({ path: { type: "string" }, content: { type: "string" } }),
    description:
      "Write the whole content of one of the actor's own actor-writable documents; it commits with the turn.",
    effect: "actor-write",
    requiredRuntimeGrant: "runtime:world-command",
    parse: (input) => {
      const value = record(input, ["path", "content"]);
      return { path: bytes(value.path, 1, 256), content: bytes(value.content, 0, 65_536) };
    },
  },
];

export const CAPABILITY_REGISTRY = new CapabilityRegistry(INTERNAL_CAPABILITIES);
