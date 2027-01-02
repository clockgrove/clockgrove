/**
 * The contract between the conformance runner and one client implementation. Every value is plain
 * JSON, so the same shapes travel as NDJSON lines to an adapter in another process or language
 * (`stdio.ts`, README.md).
 */

/** The scene scope a client observes; the same four fields as the wire `BrowserScope`. */
export interface ConformanceScope {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly spaceId: string;
}

/** An interaction command the runner asks the client to send. */
export type ConformanceCommand =
  | { readonly kind: "say"; readonly actorId: string; readonly text: string }
  | {
      readonly kind: "influence";
      readonly objectId: string;
      readonly resourceKind: string;
      readonly expectedRevision?: string;
    };

/** What the runner tells the adapter to do. The adapter answers each once it has settled. */
export type ConformanceAction =
  /** Start the client: its scene stream for `scope` (opening one socket) and its command client. */
  | {
      readonly type: "connect";
      readonly scope: ConformanceScope;
      readonly credential: string;
      readonly origin: string;
    }
  /** The client's current socket opened. */
  | { readonly type: "open" }
  /** The server sent this text frame on the current socket, verbatim. */
  | { readonly type: "deliver"; readonly frame: string }
  /** The server closed the current socket. */
  | { readonly type: "close" }
  /** The current socket reported an error. */
  | { readonly type: "error" }
  /**
   * The client's next attempts to create a socket fail at once: the platform refuses to start the
   * connection. No socket is opened, so no `socket` event is reported.
   */
  | { readonly type: "refuse" }
  /** The client's clock moves forward by `ms`; every timer due by then runs, in order. */
  | { readonly type: "advance"; readonly ms: number }
  /** Send the command; settled once its HTTP request was made, or it finished without one. */
  | { readonly type: "command"; readonly command: ConformanceCommand }
  /** Answer the outstanding HTTP request; settled once the command has its result. */
  | { readonly type: "respond"; readonly status: number; readonly body: unknown }
  /** The outstanding HTTP request gets no answer: a transport failure. Settled as `respond`. */
  | { readonly type: "unanswered" }
  /** The client no longer holds a credential: later commands have none. */
  | { readonly type: "signOut" };

/** What the adapter reports as it happens. */
export type ConformanceEvent =
  /** The client opened a new scene socket. */
  | { readonly type: "socket" }
  /** The client sent this text frame on its current socket. */
  | { readonly type: "send"; readonly frame: string }
  /**
   * The client reported its scene: status, the committed revision as a decimal string (null with
   * no scene) and the entity ids of that scene, sorted.
   */
  | {
      readonly type: "state";
      readonly status: string;
      readonly revision: string | null;
      readonly entities: readonly string[];
    }
  /** The client made an HTTP request: its method, URL path, Authorization header and JSON body. */
  | {
      readonly type: "request";
      readonly method: string;
      readonly path: string;
      readonly authorization: string | null;
      readonly body: unknown;
    }
  /**
   * A command finished: `{ receipt }` with the decoded receipt as JSON, or `{ refused }` with the
   * server's error code, plus `unauthorized: true` when the client reported a lost credential.
   */
  | { readonly type: "result"; readonly result: Readonly<Record<string, unknown>> }
  /** The client showed a transient cue; its dedupe key. */
  | { readonly type: "cue"; readonly dedupeKey: string };

/** One scenario's fresh client. */
export interface ConformanceSession {
  act(action: ConformanceAction): Promise<void>;
  /** Stops the client and releases everything the session holds. */
  end(): Promise<void>;
}

export interface ConformanceAdapter {
  /** Starts a fresh client for one scenario; every event it observes is passed to `emit`. */
  session(emit: (event: ConformanceEvent) => void): Promise<ConformanceSession>;
}
