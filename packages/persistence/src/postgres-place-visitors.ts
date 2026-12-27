import type {
  InstalledVisitorPolicy,
  JournalEventDraft,
  JournalExecuteRequest,
  LockedPartitionState,
  RuntimeAuthorizationContext,
  UnshownCommit,
  WorldCommandAppend,
  WorldPartitionScope,
} from "@clockgrove/application";
import {
  heldHere,
  isPlaced,
  sensesOf,
  standingIn,
  usesVisitorSenses,
  VISITOR_BROUGHT,
  VISITOR_DECISION,
  VISITOR_HEARING,
  VISITOR_HOLDING,
  VISITOR_SENSE,
  VISITOR_TRANSITION,
  type VisitorBody,
  type VisitorIdentity,
  visitorKey,
  visitorOf,
  type WorldVisitors,
} from "@clockgrove/application";
import type { SpaceId } from "@clockgrove/contracts";
import { asWorldOwner } from "./postgres-partition-cognition.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import {
  authorizeVisitor,
  compareListeners,
  namedPersona,
  readsEveryone,
  visitRights,
} from "./postgres-visitors.js";

type Holdings = NonNullable<LockedPartitionState["holdings"]>;
type Brought = NonNullable<LockedPartitionState["brought"]>[number];
type Route = WorldPartitionScope & { readonly spaceId: SpaceId };
type Policy = InstalledVisitorPolicy["policy"];

/** The visitor an act runs as. */
export interface PlaceCaller extends VisitorIdentity {
  readonly roles: readonly string[];
}

/** Another visitor an act reached, by the event that placed them, as the memory holds their right to
 * visit: the batch checks it again. */
export interface ReachedVisitor {
  readonly visitor: string;
  readonly eventId: string;
  readonly authorized: boolean;
}

/** What an act reads of a place's visitors. */
interface Asked {
  readonly caller: PlaceCaller | undefined;
  readonly senses: boolean;
  readonly everyone: boolean;
  readonly persona: string | undefined;
}

const admission = (caller: PlaceCaller) => JSON.stringify([visitorKey(caller), caller.roles]);

/**
 * What an act reads of a place's visitors. Their bodies, what they hold and what burns are the world's
 * own state; beside it stands only what the world does not say: who may still visit, read from
 * PostgreSQL the first time an act needs it, and whose photo or recording each brought thing is.
 */
export class PlaceVisitors {
  readonly #authorized = new Map<string, boolean>();
  readonly #admitted = new Set<string>();
  #brought: readonly Brought[];

  constructor(
    private readonly world: { readonly visitors: WorldVisitors },
    brought: readonly Brought[],
  ) {
    this.#brought = brought;
  }

  /** What `request` reads of the visitors under `policy`; `caller` when it is a visitor's own act. */
  static asked(
    request: JournalExecuteRequest,
    caller: PlaceCaller | undefined,
    policy: Policy | undefined,
    /** The command may pass the next step of an order, which visitors may be there to meet or hear. */
    passesOrder = false,
  ): Asked {
    const everyone =
      (request.command.payload as { action?: { kind?: string } } | null)?.action?.kind ===
        "accept-gift" ||
      request.command.type === "visitor.leave" ||
      (request.command.type === "visitor.join" &&
        (request.command.payload as { allowSkip?: boolean })?.allowSkip !== undefined) ||
      passesOrder ||
      readsEveryone(policy, request.command.type);
    return {
      caller,
      senses: caller !== undefined && policy !== undefined && usesVisitorSenses(policy),
      everyone,
      persona: caller === undefined ? undefined : namedPersona(request.command.payload)?.personaId,
    };
  }

  /** Whether the memory holds every right `asked` needs. */
  holds(asked: Asked): boolean {
    return (
      (asked.caller === undefined || this.#admitted.has(admission(asked.caller))) &&
      this.#unread(asked).length === 0
    );
  }

  /** Reads the rights `asked` needs and the memory lacks, in the caller's open transaction. */
  async read(
    client: PostgreSqlClient,
    authorization: RuntimeAuthorizationContext,
    route: Route,
    asked: Asked,
  ): Promise<void> {
    const { caller } = asked;
    if (caller !== undefined && !this.#admitted.has(admission(caller))) {
      await authorizeVisitor(client, { ...route, ...caller }, caller.roles);
      this.#admitted.add(admission(caller));
    }
    if (this.#unread(asked).length > 0)
      await asWorldOwner(client, authorization, route, () => this.readRights(client, route, asked));
  }

  /** Reads whether each other visitor `asked` reaches may still visit, in the world owner's step. */
  async readRights(client: PostgreSqlClient, route: Route, asked: Asked): Promise<void> {
    const unread = this.#unread(asked);
    if (unread.length === 0) return;
    const rights = await visitRights(client, route, unread);
    // An act stepped meanwhile says more of its visitor than rows it is not yet written to.
    for (const body of unread)
      if (!this.#authorized.has(visitorKey(body)))
        this.#authorized.set(visitorKey(body), rights.has(body.placedBy));
  }

  #reached({ everyone, persona }: Asked): readonly VisitorBody[] {
    const { visitors } = this.world;
    const named = persona === undefined ? [] : visitors.using(persona);
    if (!everyone) return named;
    return [...this.#players(), ...named.filter((body) => !isPlaced(body) && !body.steppedOut)];
  }

  /** Whoever is in play or only stepped out. The dead take no room and nobody waits for their yes. */
  #players() {
    return this.world.visitors
      .all()
      .filter((body) => (isPlaced(body) || body.steppedOut) && !body.needs?.diedBy);
  }

  /** Every visitor who has a place now: one who left the world hears nothing and takes no room. */
  #placed() {
    return this.world.visitors.all().filter(isPlaced);
  }

  #unread(asked: Asked): VisitorBody[] {
    return this.#reached(asked).filter((body) => !this.#authorized.has(visitorKey(body)));
  }

  /** Everything held here, in ID order. */
  get possessions(): Holdings["possessions"] {
    const { visitors } = this.world;
    return heldHere(visitors.held(), this.#brought, visitors);
  }

  get brought(): readonly Brought[] {
    return this.#brought;
  }

  /** What a visitor's act reads under its locks, and the visitors it may reach. */
  visitorFacts(asked: Asked & { readonly caller: PlaceCaller }, payload: unknown) {
    const { visitors } = this.world;
    const body = visitors.body(asked.caller);
    const visitorAnchor = body?.steppedOut?.returnTo ?? standingIn(body);
    const named = namedPersona(payload);
    let candidates = named ? visitors.using(named.personaId) : [];
    // A gift goes to whoever used the persona last; words need exactly one visitor using it here.
    if (named?.gift) candidates = [...candidates].sort((a, b) => b.turn - a.turn).slice(0, 1);
    const eligible = candidates.filter(
      (body) => isPlaced(body) && this.#authorized.get(visitorKey(body)) === true,
    );
    const local = eligible.filter((body) => body.spaceId === visitorAnchor);
    const recipient = local.length === 1 ? local[0] : undefined;
    const presentRecipient = recipient && {
      recipientPersonaId: recipient.personaId,
      recipientPrincipalId: recipient.principalId,
      recipientWorldMembershipId: recipient.worldMembershipId,
    };
    return {
      locked: {
        visitorAnchor,
        ...(this.#brought.length ? { brought: this.#brought } : {}),
        ...(asked.senses ? { visitorSenses: sensesOf(visitors, asked.caller) } : {}),
        ...(asked.everyone
          ? {
              visitorListeners: this.#listeners(),
              players: this.#players().filter((player) => this.#authorized.get(visitorKey(player))),
            }
          : {}),
        holdings: {
          possessions: this.possessions,
          presentPersonas: named?.permission
            ? eligible.map((body) => body.personaId)
            : presentRecipient
              ? [presentRecipient.recipientPersonaId]
              : [],
          ...(presentRecipient ? { presentRecipient } : {}),
        },
      },
      reached: [...(asked.everyone ? this.#players() : []), ...candidates].map(this.#right),
    };
  }

  /** What a physical act among standing sounds or games reads: the flames and who is where. */
  physicalFacts() {
    const { visitors } = this.world;
    return {
      locked: {
        ...(this.#brought.length ? { brought: this.#brought } : {}),
        visitorSenses: sensesOf(visitors, undefined),
        visitorListeners: this.#listeners(),
      },
      reached: this.#placed().map(this.#right),
    };
  }

  /** Applies a stepped act's events. The batch checks its visitor's right before it writes them. */
  apply(events: readonly JournalEventDraft[]): void {
    for (const event of events) {
      if (event.type === VISITOR_TRANSITION)
        // The batch checks this visitor's right to act before it writes the event.
        this.#authorized.set(visitorKey(visitorOf(event.attribution)), true);
      if (event.type !== VISITOR_BROUGHT) continue;
      const { objectId, personaId, mediaId, mediaKind } = event.payload as Brought;
      this.#brought = [...this.#brought, { objectId, personaId, mediaId, mediaKind }];
    }
  }

  #listeners(): NonNullable<LockedPartitionState["visitorListeners"]> {
    return this.#placed()
      .filter((body) => this.#authorized.get(visitorKey(body)))
      .map(({ principalId, worldMembershipId, personaId, spaceId }) => ({
        principalId,
        worldMembershipId,
        personaId,
        spaceId,
      }))
      .sort(compareListeners);
  }

  readonly #right = (body: VisitorBody): ReachedVisitor => ({
    visitor: visitorKey(body),
    eventId: body.placedBy,
    authorized: this.#authorized.get(visitorKey(body)) === true,
  });
}

/** Whether an act appends what a visitor sensed, heard or holds unseen, which is private evidence. */
export function writesVisitorEvidence(events: readonly JournalEventDraft[]): boolean {
  return events.some(isVisitorEvidence);
}

export function isVisitorEvidence({ type }: Pick<JournalEventDraft, "type">): boolean {
  return (
    type === VISITOR_DECISION ||
    type === VISITOR_SENSE ||
    type === VISITOR_HEARING ||
    type === VISITOR_HOLDING
  );
}

/** Where the events of `append` end in its partition, when the command's result does not show it. */
export function unshownCommit(
  { authorization, command, route }: JournalExecuteRequest,
  append: WorldCommandAppend,
  before: Pick<LockedPartitionState, "continuation" | "coveredHeadSequence">,
): UnshownCommit | undefined {
  const { events } = append;
  const unshown =
    events.length === 0
      ? before.continuation !== undefined
      : writesVisitorEvidence(events) || (append.privateResponses?.length ?? 0) > 0;
  if (append.outcome !== "committed" || !unshown) return undefined;
  const { partitionId } = route!;
  const own = events.filter((event) => event.partitionId === partitionId).length;
  return {
    commandId: command.commandId,
    scope: {
      tenantId: authorization.tenantId,
      worldId: command.target.worldId,
      timelineId: command.target.timelineId,
      partitionId,
    },
    partitionSequence: before.coveredHeadSequence + BigInt(own),
  };
}
