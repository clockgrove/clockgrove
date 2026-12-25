import type { JsonSchemaType } from "@modelcontextprotocol/server";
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
  /** The command names the partition revision it was decided on. */
  readonly partitionRevision?: true;
  /** The refused outcome of a payload the runtime would not take; undefined sends it. */
  readonly refuse?: (payload: Fields) => Fields | undefined;
  /** The refusal of a recipient the current look does not list. */
  readonly unlisted?: string;
  /** Whether what the committed command said can be erased later, so that its bytes are never kept. */
  readonly erasable?: (outcome: Fields) => boolean;
  /** The committed outcome's `text`, told even when the look after it fails. */
  readonly told?: (sent: SentCommand) => string;
  /** The committed outcome's `text`, told only with the look and perceptions after it. */
  readonly seen?: (sent: SentCommand, outcome: Fields, look: GuestLook) => string;
}

export interface GuestCommonsAction extends Ordered {
  /** The fields it needs, as the kernel's `CommonsAction` names them. */
  readonly fields: readonly string[];
  readonly optional?: readonly string[];
}

/** A family's part of the `shared_commons` tool. */
export interface GuestCommons {
  readonly actions: Readonly<Record<string, GuestCommonsAction>>;
  /** The schemas of the fields that are not plain text; one family gives each. */
  readonly schemas?: Readonly<Record<string, JsonSchemaType>>;
  /** Its part of the tool's one sentence, beginning with the punctuation that joins it. */
  readonly description: Ordered & { readonly text: string };
}

/** A committed command as the runtime answered it. */
export interface GuestCommitted {
  readonly value: Fields;
  readonly events: readonly Fields[];
  /** A reason in the world's words, never how it rules. */
  readonly plain: (code: unknown, reason: unknown) => unknown;
}

/** What `shared_talk` answers; one family gives it. */
export interface GuestTalk {
  /** The refusal of a resident the current look does not list. */
  readonly unlisted: string;
  /** The refused outcome of words the runtime would not take; undefined says them. */
  readonly refuse: (payload: Fields) => Fields | undefined;
  /** The outcome of a talk the runtime answered. */
  readonly answered: (talkId: string, resident: Fields, answer: Fields) => Fields;
  /** The outcome of a talk still without an answer. */
  readonly unanswered: (talkId: string) => Fields;
}

/** What the shared tools show and say for one family of visitor act. */
export interface GuestFamily<K extends keyof GuestFamilies = keyof GuestFamilies> {
  readonly id: K;
  readonly look?: {
    readonly fields?: { readonly [F in keyof GuestLook]?: GuestLookField<GuestLook[F]> };
    readonly actions?: readonly GuestLookActions[];
  };
  /** By command type. */
  readonly commands?: Readonly<Record<`visitor.${string}`, GuestCommand>>;
  readonly commons?: GuestCommons;
  readonly talk?: GuestTalk;
  /** By item category: what stands in for an item's words once they are erased. */
  readonly erased?: Readonly<Record<string, string>>;
  /** What a committed outcome says of its act; one whose `status` is refused is the whole answer. */
  readonly answered?: (committed: GuestCommitted) => Fields | undefined;
}
