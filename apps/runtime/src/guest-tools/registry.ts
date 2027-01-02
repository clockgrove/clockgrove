import type { CallToolResult, fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import type { GuestEdition, PublishedCitations } from "../gazette.js";
import { admissionChecks } from "../play-caller.js";
import type { Fields } from "./schema.js";
import type { Claim, SharedPlay } from "./shared-play.js";

/** What every guest tool registers with: one exchange's server and the guest’s world. */
export interface GuestToolContext {
  readonly changes?: (wake: () => void) => () => void;
  readonly visit?: ReturnType<typeof placeVisitor>;
  readonly entryHome?:
    | undefined
    | ((
        tenants: string[],
        way: { invitation: string } | { worldId: string },
      ) => Promise<{ tenantId: string; worldId: string } | undefined>);
  /** Discovery is scoped to the published pack. Calls use the full validator and authorize per token. */
  readonly guestEntry?: "private" | "shared" | "both" | undefined;
  readonly sharedFeatures?: ReadonlySet<string> | undefined;
  readonly fail: (text: string) => void;
  /** One `/v1/guests` request on this world, as the guest `token`. */
  readonly call: (path: string, token: string | undefined, init?: RequestInit) => Promise<Response>;
  /**
   * A program that plays for guests of a trusted issuer.
   */
  readonly program:
    | {
        /** A token of the guest this program calls `name`, the same guest every time. */
        readonly guest: (name?: string) => Promise<Response>;
      }
    | undefined;
  /** Only member play can select another destination without exchanging a guest credential. */
  readonly member?: {
    readonly subject: string;
    claimPass(pass: string): Promise<Response>;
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
  register(context: GuestToolContext & { readonly server: McpServer }): void;
}

const tools: GuestTool[] = [];

/** Registers `tool` after every tool defined before it; the definition order is the listing order. */
export function defineGuestTool(tool: GuestTool): GuestTool {
  tools.push(tool);
  return tool;
}

export const guestTools: readonly GuestTool[] = tools;

export type PlaceTool = "private_join" | "play_look" | "play_act" | "play_view_perceptions";
export function joinsCurrentWorld(name: string, args?: Fields) {
  return (
    name === "play_join" &&
    args?.invitation === undefined &&
    args?.worldId === undefined &&
    args?.worldName === undefined
  );
}

export function atPlace(name: string): name is PlaceTool {
  return name === "play_look" || name === "play_act" || name === "play_view_perceptions";
}
export type PlayAnswer = (
  context: GuestToolContext,
  args: Fields,
  meta?: Fields,
) => Promise<CallToolResult>;
export const placeTools = new Map<
  PlaceTool,
  { answer: PlayAnswer; input: ReturnType<typeof fromJsonSchema> }
>();
export function answerPlay(
  name: PlaceTool,
  context: GuestToolContext,
  args: Fields,
  meta?: Fields,
) {
  const answer = placeTools.get(name)?.answer;
  if (!answer) throw new Error("Missing play tool");
  return answer(context, args, meta);
}
export interface PlayVisit {
  name: PlaceTool;
  args: Fields;
  meta: Fields | undefined;
  scope: Fields;
  origin: string;
  member?: { credential: string; subject: string };
}

export function placeVisitor(
  visit: import("./shared-play.js").SharedGuest["visit"],
  shared: SharedPlay,
  origin: string,
  member?: PlayVisit["member"],
) {
  if (!visit) return;
  return async (name: PlaceTool, args: Fields, meta?: Fields) => {
    const checks = admissionChecks();
    if (checks) checks.visiting = name === "play_act" ? "act" : "read";
    return visit({
      name,
      args,
      meta,
      scope: await shared.scopeOf(String(args.token)),
      origin,
      ...(member && { member }),
    });
  };
}
