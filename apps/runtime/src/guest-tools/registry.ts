import type { JsonSchemaType, McpServer } from "@modelcontextprotocol/server";
import type { GuestEdition, PublishedCitations } from "../gazette.js";
import type { PrivateAnswers } from "./private-play.js";
import type { Fields } from "./schema.js";
import type { Claim, SharedPlay } from "./shared-play.js";

/** What every guest tool registers with: one exchange's server and the guest's game and shared play. */
export interface GuestToolContext extends PrivateAnswers {
  readonly server: McpServer;
  /** Discovery is scoped to the published pack. Calls use the full validator and authorize per token. */
  readonly sharedFeatures?: ReadonlySet<string> | undefined;
  readonly fail: (text: string) => void;
  /** One `/v1/private-games` request on this world, as the guest `token`. */
  readonly call: (path: string, token: string | undefined, init?: RequestInit) => Promise<Response>;
  /**
   * The caller as a program that plays for guests; undefined for an ordinary guest. `start` and
   * `resume` play as that program's guest, or are refused when the world does not trust it.
   */
  readonly program:
    | {
        readonly start: (body: string) => Promise<Response>;
        readonly resume: (gameId: string) => Promise<Response>;
        /** A token of the guest this program calls `name`, the same guest every time. */
        readonly guest: (name?: string) => Promise<Response>;
      }
    | undefined;
  /** Only member play can select another destination without exchanging a guest credential. */
  readonly member?: {
    readonly subject: string;
    home(): Promise<Fields>;
    bind(world: Fields): Promise<string>;
  };
  /** Report a program guest's request once the tool resolves the named guest. */
  readonly reportFor?: (token: string) => Promise<void>;
  readonly beforeLeave?: (token: string) => Promise<string | undefined>;
  readonly shared: SharedPlay;
  /** What the player's app can show, for a tool that `makes` media. */
  readonly presents?: unknown;
  /** The caller's key for a keyed action. */
  readonly key?: string;
  readonly claim?: Claim;
  /** Shared play for one more act of this exchange, charged as an exchange of its own. */
  readonly nextAct: () => SharedPlay;
  /** The world's answer to the file this exchange carried, for the tool that sends one. */
  readonly sent: Response | undefined;
  /** The world's edition for a finished in-world day; undefined where the world serves no paper. */
  readonly gazette: (day: bigint) => Promise<GuestEdition | undefined>;
  /** The causes of `eventIds` that `day`'s public feed published; undefined where there is no paper. */
  readonly cited: (
    day: bigint,
    eventIds: readonly string[],
  ) => Promise<PublishedCitations | undefined>;
}

export interface GuestTool {
  /** The tool names this module registers, in the order it registers them. */
  readonly names: readonly string[];
  /** A single visitor act that can also run inside an ordered message. */
  readonly step?: {
    schema: JsonSchemaType;
    run(context: GuestToolContext, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  register(context: GuestToolContext): void;
}

const tools: GuestTool[] = [];

/** Registers `tool` after every tool defined before it; the definition order is the listing order. */
export function defineGuestTool(tool: GuestTool): GuestTool {
  tools.push(tool);
  return tool;
}

export const guestTools: readonly GuestTool[] = tools;
