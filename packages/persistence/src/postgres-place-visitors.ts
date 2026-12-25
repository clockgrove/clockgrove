import type {
  InstalledVisitorPolicy,
  JournalEventDraft,
  JournalExecuteRequest,
  LockedPartitionState,
  RuntimeAuthorizationContext,
  WorldPartitionScope,
} from "@clockgrove/application";
import {
  decodeVisitorTransition,
  placeAfter,
  replayVisitorSenses,
  usesVisitorSenses,
  VISITOR_BROUGHT,
  VISITOR_HEARING,
  VISITOR_MOBILITY,
  VISITOR_SENSE,
  VISITOR_TRANSITION,
  visitorPossession,
} from "@clockgrove/application";
import type { CommandId, SpaceId, WorldMembershipId, WorldPersonaId } from "@clockgrove/contracts";
import { asWorldOwner } from "./postgres-partition-cognition.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import {
  compareIds,
  compareListeners,
  isPlaced,
  namedPersona,
  type PlaceAnchor,
  placeAnchors,
  placeLights,
  placeVisitor,
  readsEveryone,
} from "./postgres-visitors.js";

type Holdings = NonNullable<LockedPartitionState["holdings"]>;
type Possession = Holdings["possessions"][number];
type Brought = NonNullable<LockedPartitionState["brought"]>[number];
type Senses = NonNullable<LockedPartitionState["visitorSenses"]>;
type Route = WorldPartitionScope & { readonly spaceId: SpaceId };
type Policy = InstalledVisitorPolicy["policy"];

/** The visitor an act runs as. */
export interface PlaceCaller {
  readonly principalId: PlaceAnchor["principalId"];
  readonly worldMembershipId: WorldMembershipId;
  readonly personaId: WorldPersonaId;
  readonly roles: readonly string[];
}

/** Another visitor an act reached, by the event that placed them, as the memory holds their right to
 * visit: the batch checks it again. */
export interface ReachedVisitor {
  readonly visitor: string;
  readonly eventId: string;
  readonly authorized: boolean;
}

/** What the memory holds of one persona's visits; `reads` names what was read of them. */
interface Persona {
  readonly reads: Set<string>;
  readonly anchors: Map<string, PlaceAnchor>;
  readonly senses: Map<string, Senses>;
  /** The newest event of theirs stepped here, which may still wait for its write. */
  last: bigint;
}

/** What an act reads of a place's visitors. */
interface Asked {
  readonly caller: PlaceCaller | undefined;
  readonly senses: boolean;
  readonly everyone: boolean;
  readonly persona: string | undefined;
}

/** How many visitors' own discoveries the memory keeps; the oldest written ones are read again. */
const VISITORS_KEPT = 1_024;

const visitorKey = (visitor: Omit<PlaceCaller, "roles">) =>
  JSON.stringify([visitor.principalId, visitor.worldMembershipId, visitor.personaId]);
const callerRead = ({ caller, senses }: Asked) =>
  JSON.stringify([visitorKey(caller!), caller!.roles, senses]);
const PERSONA_READ = "rooms";

/**
 * The visitors of a place as its owner's memory holds them, every stepped act applied: who holds
 * what, the things brought in, each visitor's latest room, their discoveries, and the flames. The
 * possessions and brought things come with the place; the rest is read the first time an act needs
 * it. A read may see events the memory already applied and may miss acts not yet written, so every
 * fact joins by its partition position: the newest wins and a stepped event is never undone.
 */
export class PlaceVisitors {
  readonly #holders = new Map<string, Possession>();
  /** What each persona holds, so a look at one reads no other's. */
  readonly #hands = new Map<string, Set<string>>();
  readonly #personas = new Map<string, Persona>();
  readonly #lights = new Map<string, { readonly burning: boolean; readonly sequence: bigint }>();
  #brought: readonly Brought[];
  #possessions: readonly Possession[] | undefined;
  #lightsRead = false;
  #everyoneRead = false;
  #reading = 0;

  constructor(possessions: readonly Possession[], brought: readonly Brought[]) {
    for (const possession of possessions) this.#hold(possession.objectId, possession);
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
    const everyone = passesOrder || readsEveryone(policy, request.command.type);
    return {
      caller,
      senses: caller === undefined ? everyone : policy !== undefined && usesVisitorSenses(policy),
      everyone,
      persona: caller === undefined ? undefined : namedPersona(request.command.payload)?.personaId,
    };
  }

  /** Whether the memory holds everything `asked` names. */
  holds(asked: Asked): boolean {
    return (
      (asked.caller === undefined || this.#read(asked.caller.personaId, callerRead(asked))) &&
      (!asked.senses || this.#lightsRead) &&
      (!asked.everyone || this.#everyoneRead) &&
      (asked.persona === undefined || this.#everyoneRead || this.#read(asked.persona, PERSONA_READ))
    );
  }

  #read(persona: string, read: string): boolean {
    return this.#personas.get(persona)?.reads.has(read) === true;
  }

  /** Reads what `asked` names and the memory lacks, in the caller's open transaction. */
  async read(
    client: PostgreSqlClient,
    authorization: RuntimeAuthorizationContext,
    route: Route,
    asked: Asked,
  ): Promise<void> {
    this.#reading += 1;
    try {
      const { caller, persona } = asked;
      if (caller !== undefined && !this.#read(caller.personaId, callerRead(asked))) {
        const visit = await placeVisitor(
          client,
          authorization,
          { ...route, worldMembershipId: caller.worldMembershipId, personaId: caller.personaId },
          caller.roles,
          asked.senses,
        );
        const held = this.#persona(caller.personaId);
        if (visit.anchor) this.#place(visit.anchor);
        if (visit.senses) this.#sense(caller, visit.senses);
        held.reads.add(callerRead(asked));
      }
      if (asked.senses && !this.#lightsRead) {
        for (const { objectId, burning, sequence } of await placeLights(
          client,
          authorization,
          route,
        ))
          this.#light(objectId, burning, sequence);
        this.#lightsRead = true;
      }
      const named = persona !== undefined && !this.#read(persona, PERSONA_READ);
      if (!this.#everyoneRead && (asked.everyone || named)) {
        const anchors = await asWorldOwner(client, authorization, route, () =>
          placeAnchors(client, route, asked.everyone ? undefined : persona),
        );
        for (const anchor of anchors) this.#place(anchor);
        if (asked.everyone) this.#everyoneRead = true;
        else this.#persona(persona!).reads.add(PERSONA_READ);
      }
    } finally {
      this.#reading -= 1;
    }
  }

  get possessions(): readonly Possession[] {
    this.#possessions ??= [...this.#holders.values()].sort((a, b) =>
      compareIds(a.objectId, b.objectId),
    );
    return this.#possessions;
  }

  get brought(): readonly Brought[] {
    return this.#brought;
  }

  /**
   * Who holds the things `objectIds` name, and what `personaId` holds, in ID order: the entries of
   * `possessions` a look reads, found by thing and by persona without walking the rest.
   */
  held(objectIds: readonly string[], personaId: string): readonly Possession[] {
    return [...new Set([...objectIds, ...(this.#hands.get(personaId) ?? [])])]
      .flatMap((objectId) => this.#holders.get(objectId) ?? [])
      .sort((a, b) => compareIds(a.objectId, b.objectId));
  }

  /** What a lone visitor act reads under its locks, and the visitors it may reach. */
  visitorFacts(asked: Asked & { readonly caller: PlaceCaller }, payload: unknown) {
    const { caller } = asked;
    const key = visitorKey(caller);
    const own = this.#personas.get(caller.personaId);
    const visitorAnchor = own?.anchors.get(key)?.spaceId ?? null;
    const named = namedPersona(payload);
    let candidates = named
      ? [...(this.#personas.get(named.personaId)?.anchors.values() ?? [])]
      : [];
    // A gift goes to whoever used the persona last; words need exactly one visitor using it here.
    if (named?.gift)
      candidates = candidates
        .sort((a, b) => (a.sequence < b.sequence ? 1 : a.sequence > b.sequence ? -1 : 0))
        .slice(0, 1);
    const local = candidates.filter(
      (candidate) =>
        candidate.authorized && isPlaced(candidate) && candidate.spaceId === visitorAnchor,
    );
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
        ...(asked.senses ? { visitorSenses: this.#sensesOf(own?.senses.get(key)) } : {}),
        ...(asked.everyone ? { visitorListeners: this.#listeners() } : {}),
        holdings: {
          possessions: this.possessions,
          presentPersonas: presentRecipient ? [presentRecipient.recipientPersonaId] : [],
          ...(presentRecipient ? { presentRecipient } : {}),
        },
      },
      reached: [...(asked.everyone ? this.#everyone() : []), ...candidates].map(reachedOf),
    };
  }

  /** What a physical act among standing sounds or games reads: the flames, who is where, who holds what. */
  physicalFacts() {
    return {
      locked: {
        visitorSenses: this.#sensesOf(undefined),
        visitorListeners: this.#listeners(),
        hands: this.possessions,
      },
      reached: this.#everyone().map(reachedOf),
    };
  }

  /** Applies a stepped act's events, the first at partition position `first`. */
  apply(events: readonly JournalEventDraft[], commandId: CommandId, first: bigint): void {
    for (const [index, event] of events.entries()) {
      const sequence = first + BigInt(index);
      if (event.type === VISITOR_MOBILITY || event.type === VISITOR_BROUGHT) this.#carry(event);
      if (event.type !== VISITOR_TRANSITION && event.type !== VISITOR_SENSE) continue;
      const { principalId, worldMembershipId, personaId } = event.attribution;
      if (!principalId || !worldMembershipId || !personaId)
        throw new TypeError("a visitor event names its visitor");
      const visitor = { principalId, worldMembershipId, personaId };
      this.#persona(personaId).last = sequence;
      this.#sense(visitor, replayVisitorSenses(visitor, [{ ...event, commandId }]).senses);
      if (event.type === VISITOR_TRANSITION)
        // The batch checks this visitor's right to act before it writes the event.
        this.#place({
          ...visitor,
          spaceId: placeAfter(decodeVisitorTransition(event)),
          eventId: event.eventId,
          sequence,
          authorized: true,
        });
      const fact = event.payload as { kind: string; objectId: string; burning?: boolean };
      if (event.type === VISITOR_SENSE && fact.kind === "light-changed")
        this.#light(fact.objectId, fact.burning === true, sequence);
    }
  }

  /** Forgets the oldest visitors past the limit once everything they did is written. */
  trim(written: bigint): void {
    if (this.#personas.size <= VISITORS_KEPT || this.#reading > 0) return;
    let over = [...this.#personas.values()].filter(({ reads }) => reads.size > 0).length;
    for (const [personaId, persona] of this.#personas) {
      if (over <= VISITORS_KEPT) return;
      if (persona.reads.size === 0 || persona.last > written) continue;
      // A place with standing sounds hears for every visitor, so their rooms stay.
      if (this.#everyoneRead) {
        persona.reads.clear();
        persona.senses.clear();
      } else this.#personas.delete(personaId);
      over -= 1;
    }
  }

  #persona(personaId: string): Persona {
    let persona = this.#personas.get(personaId);
    if (persona === undefined) {
      persona = { reads: new Set(), anchors: new Map(), senses: new Map(), last: 0n };
      this.#personas.set(personaId, persona);
    }
    return persona;
  }

  #place(anchor: PlaceAnchor): void {
    const { anchors } = this.#persona(anchor.personaId);
    const key = visitorKey(anchor);
    const held = anchors.get(key);
    if (held === undefined || held.sequence < anchor.sequence) anchors.set(key, anchor);
  }

  /** Discoveries and doors used only add up; the flames are the place's, kept apart. */
  #sense(visitor: Omit<PlaceCaller, "roles">, { discoveries, crossings }: Senses): void {
    const { senses } = this.#persona(visitor.personaId);
    const key = visitorKey(visitor);
    const held = senses.get(key);
    senses.set(key, {
      burning: [],
      discoveries: [
        ...(held?.discoveries ?? []),
        ...discoveries.filter(
          (one) => !held?.discoveries.some((other) => other.objectId === one.objectId),
        ),
      ],
      crossings: [
        ...(held?.crossings ?? []),
        ...crossings.filter(
          (one) =>
            !held?.crossings.some(
              (other) =>
                other.fromSpaceId === one.fromSpaceId &&
                other.spaceId === one.spaceId &&
                other.exit === one.exit,
            ),
        ),
      ],
    });
  }

  #light(objectId: string, burning: boolean, sequence: bigint): void {
    const held = this.#lights.get(objectId);
    if (held === undefined || held.sequence < sequence)
      this.#lights.set(objectId, { burning, sequence });
  }

  #hold(objectId: string, possession: Possession | null): void {
    const before = this.#holders.get(objectId)?.holder;
    if (before?.kind === "persona") {
      const hands = this.#hands.get(before.personaId);
      hands?.delete(objectId);
      if (hands?.size === 0) this.#hands.delete(before.personaId);
    }
    if (possession === null) {
      this.#holders.delete(objectId);
      return;
    }
    this.#holders.set(objectId, possession);
    const { holder } = possession;
    if (holder.kind !== "persona") return;
    const hands = this.#hands.get(holder.personaId) ?? new Set();
    this.#hands.set(holder.personaId, hands.add(objectId));
  }

  #carry(event: JournalEventDraft): void {
    const payload = event.payload as {
      kind?: string;
      objectId?: string;
      action?: { objectId?: string };
      mediaId: string;
      mediaKind: string;
      personaId: string;
    };
    // A thing that left for another place has no holder event here, as the rows' read says.
    if (event.type === VISITOR_MOBILITY && payload.kind === "crossSpace") return;
    const objectId = payload.action?.objectId ?? payload.objectId;
    if (objectId === undefined) throw new TypeError("a carried thing has an ID");
    const possession = visitorPossession(event);
    this.#hold(objectId, possession);
    this.#possessions = undefined;
    if (event.type === VISITOR_BROUGHT)
      this.#brought = [
        ...this.#brought,
        {
          objectId: objectId as Brought["objectId"],
          personaId: payload.personaId as Brought["personaId"],
          mediaId: payload.mediaId,
          mediaKind: payload.mediaKind === "sound" ? "sound" : "photo",
        },
      ];
  }

  #sensesOf(own: Senses | undefined): Senses {
    return {
      burning: [...this.#lights]
        .filter(([, { burning }]) => burning)
        .map(([objectId]) => objectId as Senses["burning"][number]),
      discoveries: own?.discoveries ?? [],
      crossings: own?.crossings ?? [],
    };
  }

  #everyone() {
    return [...this.#personas.values()].flatMap(({ anchors }) =>
      [...anchors.values()].filter(isPlaced),
    );
  }

  #listeners(): NonNullable<LockedPartitionState["visitorListeners"]> {
    return this.#everyone()
      .filter(({ authorized }) => authorized)
      .map(({ principalId, worldMembershipId, personaId, spaceId }) => ({
        principalId,
        worldMembershipId,
        personaId,
        spaceId,
      }))
      .sort(compareListeners);
  }
}

function reachedOf(anchor: PlaceAnchor): ReachedVisitor {
  return {
    visitor: visitorKey(anchor),
    eventId: anchor.eventId,
    authorized: anchor.authorized,
  };
}

/** Whether an act appends what a visitor sensed or heard, which is private evidence. */
export function writesVisitorEvidence(events: readonly JournalEventDraft[]): boolean {
  return events.some(isVisitorEvidence);
}

export function isVisitorEvidence({ type }: Pick<JournalEventDraft, "type">): boolean {
  return type === VISITOR_SENSE || type === VISITOR_HEARING;
}
