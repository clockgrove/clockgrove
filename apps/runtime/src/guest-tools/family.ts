import type { JsonSchemaType } from "@modelcontextprotocol/server";
import type { ShownFile } from "./opened-file.js";
import type { Fields } from "./schema.js";

/**
 * The families of visitor act the shared tools serve. Each file in `families/` adds its own id
 * here, and nothing else does.
 */
// biome-ignore lint/suspicious/noEmptyInterface: each family's file adds its id
export interface GuestFamilies {}

/** What a shared look shows beside its `actions`. Each family's file adds the fields it gives. */
// biome-ignore lint/suspicious/noEmptyInterface: each family's file adds its fields
export interface GuestLook {}

/**
 * Where a part goes among every family's parts of its sort, lowest first; clients see that order.
 * Parts with the same order go by name.
 */
export interface Ordered {
  readonly order: number;
}

export interface GuestLookField<Value> extends Ordered {
  /** The field's value from the runtime's look; undefined leaves the field out. */
  readonly value: (seen: Fields) => Value | undefined;
}

export interface GuestLookActions extends Ordered {
  /** Open to someone invited only to watch, too. */
  readonly watching?: true;
  /** The typed actions the runtime's look allows now. */
  readonly actions: (seen: Fields) => readonly Fields[];
}

/** A command as it was sent: its payload and, for a whisper, the listener's name. */
export interface SentCommand {
  readonly payload: Fields | undefined;
  readonly listener: string | undefined;
}

export interface GuestCommand {
  /** A successful retry must deliver the opening before the first look. */
  readonly entering?: true;
  /** Extra observations before advancing perceptions on a committed act or a waiting entry. */
  readonly report?: (
    observe: GuestPlay["observe"],
    token: string,
    scope: Fields,
    payload?: Fields,
  ) => Promise<Fields> | undefined;
  /** The command names the partition revision it was decided on. */
  readonly partitionRevision?: true;
  /** The refused outcome of a payload the runtime would not take; undefined sends it. */
  readonly refuse?: (payload: Fields) => Fields | undefined;
  /** The refusal of a recipient the current look does not list. */
  readonly unlisted?: string;
  /** Whether what the committed command said can be erased later, so that its bytes are never kept. */
  readonly erasable?: (outcome: Fields) => boolean;
  /** Strip player input before keeping a pending command for a digest-matched retry. */
  readonly keyEnvelope?: (bytes: string) => string;
  /** Whether a keyed repeat should read the same command's receipt again for later results. */
  readonly refreshReceipt?: (outcome: Fields) => boolean;
  /** The committed outcome's `text`, told even when the look after it fails. */
  readonly told?: (sent: SentCommand) => string;
  /** The ordinary command chosen by a wrapped act, when it happened. */
  readonly underlying?: (
    sent: SentCommand,
    receipt: Fields,
  ) => { type: string; payload: Fields } | undefined;
  /** The sound cue for an act committed in the space the guest now sees. */
  readonly performed?: (
    sent: SentCommand,
    receipt: Fields,
  ) =>
    | {
        kind:
          | "move"
          | "pickup"
          | "put"
          | "drop"
          | "light"
          | "extinguish"
          | "fasten"
          | "unfasten"
          | "force"
          | "bar";
        target: string;
      }
    | undefined;
  /** The committed outcome's `text`, told only with the look and perceptions after it. */
  readonly seen?: (sent: SentCommand, outcome: Fields, look: GuestLook) => string;
}

export interface GuestCommonsAction {
  /** The fields it needs, as the kernel's `CommonsAction` names them. */
  readonly fields: readonly string[];
  readonly optional?: readonly string[];
  /** Its `kind` in `play_act`, and what is said of it, where another act there has its name. */
  readonly played?: { readonly kind: string; readonly description: string };
}

/** A family's part of the `play_act` tool; the families' parts go by `order`. */
export interface GuestCommons extends Ordered {
  /** Its acts, in the order clients see them. */
  readonly actions: Readonly<Record<string, GuestCommonsAction>>;
  /** The schemas of its fields that are not plain text; a field two families take is alike in both. */
  readonly schemas?: Readonly<Record<string, JsonSchemaType>>;
  /** Its part of the tool's one sentence, beginning with the punctuation that joins it. */
  readonly description: string;
  /** The play tool that does these acts, so that `play_act` takes none of them. */
  readonly playTool?: string;
}

/** A committed command as the runtime answered it. */
export interface GuestCommitted {
  readonly value: Fields;
  readonly events: readonly Fields[];
  /** A reason in the world's words, never how it rules. */
  readonly plain: (code: unknown, reason: unknown) => unknown;
}

/** What shared play lends a family that asks the world for more than a command's outcome. */
export interface GuestPlay {
  /** The guest's shared-space scope, its exchange charged; refused unless the world lets guests in. */
  readonly scopeOf: (token: string) => Promise<Fields>;
  /** One read of the world, asked again while it catches up. */
  readonly observe: (path: string, token: string, scope: Fields, extra?: Fields) => Promise<Fields>;
  /** One request, answered as it came. */
  readonly send: (
    serve: "games" | "runtime",
    path: string,
    token?: string,
    body?: unknown,
  ) => Promise<Response>;
  /** Asks a route that answers the same body again as it did the first time, again on a 5xx. */
  readonly ask: (
    path: string,
    token: string,
    body: Fields,
  ) => Promise<{
    readonly status: number;
    readonly body: unknown;
    /** It may have been done all the same. */
    readonly unanswered: boolean;
    /** Any other answer, as a refused outcome. */
    readonly refusal: () => Fields;
  }>;
  /** `outcome` with what the guest observes after it; `type` and `payload` are the act it tells of. */
  readonly observed: (
    token: string,
    scope: Fields,
    outcome: Fields,
    type?: string,
    payload?: Fields,
  ) => Promise<Fields>;
  /** The body of a refusal, or undefined for any other failure. */
  readonly refusalOf: (error: unknown) => Fields | undefined;
}

/** What `talk` answers; one family gives it. */
export interface GuestTalk {
  /** The refusal of a resident the current look does not list. */
  readonly unlisted: string;
  /** The refused outcome of words the runtime would not take; undefined says them. */
  readonly refuse: (payload: Fields) => Fields | undefined;
  /**
   * Says `text` aloud to a resident and answers what they said and did. One `talkId` is one talk:
   * asked again with it, the world answers the same talk and neither line is said twice, so an
   * unanswered one is `pending` with its `talkId`.
   */
  readonly say: (
    play: GuestPlay,
    token: string,
    scope: Fields,
    resident: Fields,
    text: string,
    talkId?: string,
  ) => Promise<Fields>;
}

/** What a tool that `opens` answers beside a committed play; one family gives it. */
export interface GuestOpening {
  /** What the player's app may open of the play `eventId`, or why it has only words. */
  readonly open: (
    play: GuestPlay,
    token: string,
    eventId: unknown,
    presents: unknown,
  ) => Promise<{
    readonly media: Fields;
    /** The file the app can show. */
    readonly shown?: ShownFile;
    /** It was deleted since: the rest of the answer loses its words, these where they are known. */
    readonly gone?: { readonly words?: unknown };
  }>;
}

/** What the shared tools show and say for one family of visitor act. */
export interface GuestFamily<K extends keyof GuestFamilies = keyof GuestFamilies> {
  readonly id: K;
  readonly look?: {
    readonly fields?: { readonly [F in keyof GuestLook]?: GuestLookField<GuestLook[F]> };
    readonly actions?: readonly GuestLookActions[];
    /** Keep details for matching this look to the guest's fresh perceptions. */
    readonly remember?: (look: GuestLook, seen: Fields) => void;
    readonly perceptions?: (look: GuestLook, items: Fields[]) => Fields[];
  };
  /** By command type. */
  readonly commands?: Readonly<Record<`visitor.${string}`, GuestCommand>>;
  readonly commons?: GuestCommons;
  readonly talk?: GuestTalk;
  readonly opening?: GuestOpening;
  /** By item category: what stands in for an item's words once they are erased. */
  readonly erased?: Readonly<Record<string, string>>;
  /** What a committed outcome says of its act; one whose `status` is refused is the whole answer. */
  readonly answered?: (committed: GuestCommitted) => Fields | undefined;
}
