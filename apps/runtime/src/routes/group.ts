import type { RuntimeLogEvent } from "@clockgrove/application";
import type { TrustedRuntimeRequestAuthenticator } from "../trusted-composition.js";
import type { RuntimeWorker } from "../worker.js";
import type { RequestNote } from "./requests.js";

/** The groups of routes. Each file in `groups/` adds its own id here, and nothing else does. */
// biome-ignore lint/suspicious/noEmptyInterface: each group's file adds its id
export interface RouteGroups {}

/** The deployment's ports only one group uses: part of `RuntimeOwnerBindings`, added by its file. */
// biome-ignore lint/suspicious/noEmptyInterface: a group's file adds its ports
export interface RouteBindings {}

/** What the server gives every route: who is asking, the deployment's ports, and shared steps. */
export type RouteServer = Pick<
  RuntimeWorker,
  | "addressed"
  | "audited"
  | "authenticator"
  | "bindings"
  | "freeTextSafety"
  | "guestTalk"
  | "logger"
  | "mediaGrant"
  | "observationRefusal"
  | "personalDetails"
  | "sensitiveText"
  | "submitWorldCommand"
  | "worldCommand"
  | "worldCommandFailure"
>;

/** The grant a route's caller must hold, as its handler asks the authenticator for it. */
export interface GrantRight {
  readonly grant: string;
  /** Which of a branch's own rights stands for the grant there; none keeps the world's. */
  readonly access?: Parameters<TrustedRuntimeRequestAuthenticator["authorize"]>[3];
  /** Someone let in only to watch holds the observe grant instead, and is let through. */
  readonly watchers?: true;
}

/**
 * What a route no single grant opens checks: the grant of the `command` sent, that the bearer is a
 * `guest`, or the caller's `membership` of each world answered.
 */
export interface OtherRight {
  readonly checks: "command" | "guest" | "membership";
}

export type RouteRight = GrantRight | OtherRight;

interface StatedRoute<Right extends RouteRight> {
  readonly path: string;
  readonly right: Right;
  /** The event its one log record is written under; `null` writes none. */
  readonly logs: RuntimeLogEvent | null;
}

export interface Route extends StatedRoute<RouteRight> {
  readonly method: "GET" | "POST";
  answer(server: RouteServer, request: Request, note: RequestNote): Promise<Response>;
}

/** One route, whose handler is given the right the route states: a `POST` unless it says `GET`. */
export function route<Right extends RouteRight>({
  handle,
  method = "POST",
  ...stated
}: StatedRoute<Right> & {
  readonly method?: Route["method"];
  handle(server: RouteServer, request: Request, note: RequestNote, right: Right): Promise<Response>;
}): Route {
  return {
    ...stated,
    method,
    answer: (server, request, note) => handle(server, request, note, stated.right),
  };
}

/** The routes one feature serves. Its file is `groups/<id>.ts`, and `groups.ts` lists it. */
export interface RouteGroup<Id extends keyof RouteGroups = keyof RouteGroups> {
  readonly id: Id;
  readonly routes: readonly Route[];
}
