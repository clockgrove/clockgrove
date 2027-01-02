import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { CommandWorld, WorldBehaviorPolicy, WorldState } from "@clockgrove/domain";
import type {
  CarryingFact,
  decideVisitorAction,
  PerceivedCognition,
  Possession,
  VisitorMap,
  VisitorSenses,
  WorldPerceptionPolicy,
} from "@clockgrove/kernel";
import type { StoredEvent } from "../journal-reader.js";
import type { ControlRecord } from "../world-command/record.js";
import type { WorldCommandAppend } from "../world-command/types.js";
import type { VisitorAct } from "./act.js";
import type { VisitorOffer, VisitorScene } from "./offers.js";

/**
 * The families of visitor act, by id. Each family's file adds its own member with
 * `declare module`: the fields its decided act carries, such as `{ readonly speech: Speech }`.
 */
// biome-ignore lint/suspicious/noEmptyInterface: every family's own file adds its member.
export interface VisitorFamilies {}

export type VisitorFamilyId = keyof VisitorFamilies;

type FieldsOf<Id extends VisitorFamilyId> = Id extends unknown ? VisitorFamilies[Id] : never;
type KeyIn<Fields> = Fields extends unknown ? keyof Fields : never;
type ValueIn<Fields, Key extends PropertyKey> = Fields extends unknown
  ? Key extends keyof Fields
    ? Fields[Key]
    : never
  : never;

/** Every field some family's act carries, each absent from the acts of the others. */
export type VisitorActFields = {
  readonly [Key in KeyIn<FieldsOf<VisitorFamilyId>>]?: ValueIn<FieldsOf<VisitorFamilyId>, Key>;
};

export interface InstalledVisitorPolicy {
  /** UTS #39 comparison supplied by the host for first guest admission. */
  readonly playerNameSkeleton?: (name: string) => string;
  readonly shopQuoteSalt?: string;
  readonly contentHash: string;
  readonly policy: VisitorMap;
  /** The pack's plain facts of bodies and things, for a world whose visitors handle things. */
  readonly facts?: readonly CarryingFact[];
  readonly spaceDefinitions?: readonly {
    id: string;
    version: number;
    parent: { id: string; version: number } | null;
    frame: { frameId: string };
  }[];
}

type Decision = ReturnType<typeof decideVisitorAction>;
export type VisitorAccepted = Extract<Decision, { ok: true }>;
export type VisitorDeclined = Extract<Decision, { ok: false }>;

/** Whether the visitor may try the act from where they are, and what it is: `Fields`. */
export type DecideVisitorAct<Fields> = (
  anchor: SpaceId | null,
  context?: {
    readonly state: WorldState;
    readonly senses: VisitorSenses;
    readonly possessions?: readonly Possession[];
    readonly amounts?: VisitorMap["amounts"];
  },
) => VisitorDeclined | (VisitorAccepted & Fields);

/** The payload of a visitor command: an object of schema version 1. */
export type VisitorPayload = Readonly<Record<string, unknown>>;

/** A command's own text, and the visitor who sent it, before anything is locked. */
export interface VisitorCommand {
  readonly type: string;
  readonly payload: VisitorPayload;
  readonly installed: InstalledVisitorPolicy;
  readonly personaId: WorldPersonaId;
}

/** An act the rules allow, as it would be appended (`VisitorAct.append`), with nothing written. */
export interface JudgedAct {
  readonly type: string;
  readonly payload: object | null;
  readonly record: ControlRecord;
}

/** Where a visitor stands as their act's reads are gathered. */
export interface VisitorPlace {
  readonly policy: VisitorMap;
  readonly anchor: SpaceId | undefined;
  readonly places?: VisitorSenses["places"];
  readonly personaId: string;
  readonly world: CommandWorld;
  readonly behavior: WorldBehaviorPolicy;
}

/** A recorded visitor event, as a replay or the perception catch-up reads it. */
export interface RecordedVisitorEvent {
  readonly type: string;
  readonly eventId: string;
  readonly commandId: string;
  readonly privacyClass?: string;
  readonly payload?: unknown;
  readonly payloadHash?: string;
  readonly simulationTime?: bigint | string;
  readonly attribution?: NonNullable<VisitorFactEvent["attribution"]>;
}

/** A recorded visitor event with what its facts need: whose it is, its id, and its verified payload. */
export interface VisitorFactEvent {
  readonly type: string;
  readonly eventId?: string;
  readonly payload?: unknown;
  readonly payloadHash?: string;
  readonly attribution?: Pick<
    StoredEvent["attribution"],
    "principalId" | "worldMembershipId" | "personaId"
  >;
}

/** Who perceives a recorded act, on the state after it; `undefined` when nobody could. */
export type PerceiveRecorded = (
  state: WorldState,
  policy: WorldPerceptionPolicy,
  options: { readonly seekingFood: boolean },
) => readonly PerceivedCognition[] | undefined;

/**
 * One family of visitor act on the living path: what its commands say, its rules and refusals, and
 * what it records. Its file is `families/<id>.ts`.
 */
export interface VisitorFamily<Id extends VisitorFamilyId = VisitorFamilyId> {
  readonly id: Id;
  /** Families that share a command or event type are asked in this order, 0 unless it is given. */
  readonly order?: number;
  /** The command types it answers. */
  readonly commands: readonly string[];
  /** The journal event types it records beside the kernel's own. */
  readonly events: readonly string[];
  /** Those of `events` whose content perception replay gives, for rules that answer what a character perceives. */
  readonly perceivedEvents?: readonly string[];
  /** The grant a command of `type` needs, when it isn't `runtime:world-command`. */
  grant?(type: string): string;
  /** Residents perceive its acts, or those of these commands, which read the world's perception policy. */
  readonly perceived?: true | readonly string[];
  /** This act can pick up an owner's property, alone or through another person. */
  readonly checksGuards?: true;
  /** The perceived commands that read nothing characters have learned, so they do not load it. */
  readonly unlearned?: readonly string[];
  /** The refusals of `decode`'s decision that the journal names as denials; all, unless given. */
  readonly recordedDenials?: readonly string[];
  /** Reads a command, or `undefined` when it isn't one of this family's. */
  decode(command: VisitorCommand): DecideVisitorAct<VisitorFamilies[Id]> | undefined;
  /** The ordinary command one of this family's carries, whose act `VisitorAct.carried` is. */
  carries?(command: Pick<VisitorCommand, "payload">): Pick<VisitorCommand, "type" | "payload">;
  /**
   * The things the act names, read with what they hold, those read with their whole room (`things`),
   * and the spaces it reaches besides the visitor's own, when it reads only those. A family without it, or an answer of `undefined`, reads the world whole.
   */
  reads?(
    command: Pick<VisitorCommand, "type" | "payload">,
    place: VisitorPlace,
  ):
    | {
        readonly named?: Iterable<string>;
        readonly things?: readonly string[];
        readonly spaces?: readonly SpaceId[];
        /** The visitors it is about, by their personas, wherever they stand. */
        readonly personas?: readonly string[];
        /** Include visitors in the actor’s room for ownership refusals or recall witnesses. */
        readonly localVisitors?: true;
        /** Whether it may stop someone's walk in the visitor's space (`visitorStops`). */
        readonly stops?: boolean;
      }
    | undefined;
  /**
   * The acts of this family open to a visitor where they stand, which their own words may become.
   * One that turns out not to be allowed is refused as the named command is.
   */
  offers(scene: VisitorScene): readonly VisitorOffer[];
  /** Judges the act on the locked state and records it. */
  run(act: VisitorAct, decided: VisitorAccepted & VisitorFamilies[Id]): WorldCommandAppend;
  /** Folds a recorded event, by type, into the state; `undefined` when it is another family's. */
  readonly replay?: Readonly<
    Record<string, (state: WorldState, payload: unknown) => WorldState | undefined>
  >;
  /**
   * What a recorded event, by type, says of its visitor's body, or of who holds a thing and whether it
   * burns; `undefined` when it is another family's. A live act folds these onto the state it made, and
   * a replay after `replay`, so both write the same rows.
   */
  readonly facts?: Readonly<
    Record<string, (state: WorldState, event: VisitorFactEvent) => WorldState | undefined>
  >;
  /** How a recorded event is perceived after the fact; `null` leaves the event out whole. */
  recover?(event: RecordedVisitorEvent): PerceiveRecorded | null | undefined;
  /** The event as command and inspection surfaces carry it, for one whose content is private. */
  receipt?(event: StoredEvent): StoredEvent;
}
