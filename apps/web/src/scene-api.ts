import {
  emptyScene,
  reduceSceneState,
  SceneProjectionClient,
  type SceneSocketFactory,
  type SceneStateProjection,
  type SceneStateProjectionEvent,
  sameSceneScope,
  sceneSocket,
} from "@clockgrove/client";
import {
  type BrowserScope,
  type ClientViewTrace,
  type ClientViewTraceRequest,
  COMMAND_RECEIPT_STATUSES,
  type CommandId,
  decodeClientViewTrace,
  decodeConversationList,
  decodeConversationSession,
  decodeConversationTranscript,
  decodeEntitySelection,
  decodeFlashback,
  decodeFlashbackMarks,
  decodeFollowDisposition,
  decodeInfluenceReceipt,
  decodeOfferChoice,
  decodeOfferList,
  decodeRecordedWhy,
  decodeRunWalk,
  decodeSayReceipt,
  decodeTalkReceipt,
  decodeTalkStreamFrame,
  decodeTurnStatus,
  decodeWorldDirectory,
  decodeWorldReadiness,
  decodeWorldStatus,
  type EntitySelection,
  type EntitySelectionRequest,
  type EventId,
  type Flashback,
  type FlashbackEntry,
  type FlashbackMarks,
  type FlashbackMarksRequest,
  type FlashbackRequest,
  type FollowDisposition,
  type InfluenceReceipt,
  type ObjectId,
  type RecordedWhy,
  type RecordedWhyEntry,
  type RecordedWhyRequest,
  type RunSummary,
  type SayReceipt,
  type SpaceId,
  type TalkReceipt,
  TERMINAL_TURN_PHASES,
  type UsagePage,
  type WorldDirectory,
  type WorldDirectoryEntry,
  type WorldReadiness,
  type WorldStatus,
} from "@clockgrove/contracts";
import { QueryClient, QueryObserver, skipToken } from "@tanstack/react-query";
import {
  ApiRefusal,
  type BrowserAuthenticationPort,
  type BrowserSession,
  localSessionAuthentication,
} from "./api.js";
import { clientMeasurements, measure } from "./measurements.js";
import {
  type DirectoryQueryKey,
  type EntityQueryKey,
  type FlashbackQueryKey,
  flashbackProjection,
  type MarksQueryKey,
  marksProjection,
  sceneProjectionKey,
  selectionProjection,
  type ViewTraceQueryKey,
  viewTraceProjection,
  type WhyQueryKey,
  WORLD_STATUS_REFRESH_MS,
  whyProjection,
  worldStatusKeyPrefix,
  type ZoneMarksQueryKey,
} from "./scene-queries.js";

export type {
  FlashbackProjection,
  SelectionProjection,
  ViewTraceProjection,
  WhyProjection,
} from "./scene-queries.js";

function answers(request: RecordedWhyRequest, value: RecordedWhy): boolean {
  const { entry } = value;
  if ("eventId" in request) return entry.kind === "event" && entry.eventId === request.eventId;
  if ("scheduleId" in request)
    return (
      entry.kind === "scheduled-action" &&
      entry.scheduleId === request.scheduleId &&
      entry.idempotencyKey === request.idempotencyKey
    );
  return entry.kind === "command" && value.commandId === request.commandId;
}

/** A flashback answers the entry it was asked for, never another. */
function answersFlashback(request: FlashbackEntry, value: Flashback): boolean {
  return "eventId" in request
    ? "eventId" in value.entry && value.entry.eventId === request.eventId
    : "commandId" in value.entry && value.entry.commandId === request.commandId;
}

/** A transport or server failure decided nothing; a refusal is the server's answer. */
function outcomeOf(status: number, accepted: boolean): "accepted" | "refused" | "failed" {
  if (accepted) return "accepted";
  return status === 0 || status >= 500 ? "failed" : "refused";
}

type ConversationEndpoint =
  | "/v1/runtime/conversations/archive"
  | "/v1/runtime/conversations/create"
  | "/v1/runtime/conversations/delete"
  | "/v1/runtime/conversations/list"
  | "/v1/runtime/conversations/read"
  | "/v1/runtime/conversations/title"
  | "/v1/runtime/turns/status"
  | "/v1/runtime/runs/inspect"
  | "/v1/runtime/runs/search"
  | "/v1/runtime/turns/cancel"
  | "/v1/runtime/activations/inspect"
  | "/v1/runtime/activations/configure"
  | "/v1/runtime/conversations/offers"
  | "/v1/runtime/conversations/offers/choose"
  | "/v1/runtime/usage/query";

export interface InternalGrant {
  readonly capability: string;
  readonly effect: string;
  readonly callsPerTurn: number;
  readonly commandTypes?: readonly string[];
  readonly revoked: boolean;
}
export interface ActorGrants {
  readonly grants: readonly InternalGrant[];
  readonly policy: {
    readonly allowModel: boolean;
    readonly modelBudget: number;
    readonly revokedCapabilities: readonly string[];
  };
  readonly modelCallsReserved: number;
  /** The current budget period; absent from an older runtime. */
  readonly period?: {
    readonly periodMs: number;
    readonly wakeLimit: number;
    readonly wakes: number;
    readonly endsAt: number;
  };
  /** False when another member owns the actor's policy: no budget shown, no revoke offered. */
  readonly policyOwned: boolean;
}

function decodePeriod(value: unknown): Pick<ActorGrants, "period"> {
  const p = value as Record<string, unknown> | undefined;
  return typeof p?.periodMs === "number" &&
    typeof p.wakeLimit === "number" &&
    typeof p.wakes === "number" &&
    typeof p.endsAt === "number"
    ? { period: { periodMs: p.periodMs, wakeLimit: p.wakeLimit, wakes: p.wakes, endsAt: p.endsAt } }
    : {};
}

function decodeActorGrants(body: unknown): ActorGrants | undefined {
  const value = body as Record<string, unknown> | undefined;
  const list = value?.grants;
  const policy = value?.policy as Record<string, unknown> | undefined;
  if (!Array.isArray(list) || !policy) return undefined;
  const revoked = Array.isArray(policy.revokedCapabilities)
    ? policy.revokedCapabilities.filter((item): item is string => typeof item === "string")
    : [];
  return {
    grants: list.flatMap((item: Record<string, unknown>) =>
      typeof item?.capability === "string" &&
      typeof item.effect === "string" &&
      typeof item.callsPerTurn === "number"
        ? [
            {
              capability: item.capability,
              effect: item.effect,
              callsPerTurn: item.callsPerTurn,
              ...(Array.isArray(item.commandTypes)
                ? {
                    commandTypes: item.commandTypes.filter(
                      (type): type is string => typeof type === "string",
                    ),
                  }
                : {}),
              revoked: item.revoked === true,
            },
          ]
        : [],
    ),
    policy: {
      allowModel: policy.allowModel === true,
      modelBudget: typeof policy.modelBudget === "number" ? policy.modelBudget : 0,
      revokedCapabilities: revoked,
    },
    modelCallsReserved:
      typeof value?.modelCallsReserved === "number" ? value.modelCallsReserved : 0,
    policyOwned: value?.policyOwned === true,
    ...decodePeriod(value?.period),
  };
}

/**
 * Decision: up to 3 resends (4 attempts) of an interrupted Talk. An interruption means the owner was
 * lost, and a Durable Object's next incarnation takes the turn over at once, so the first resend
 * normally settles it; each attempt moves the turn past at least one checkpoint, so 3 covers losses
 * at successive phases. Only `503 turn_interrupted` or a stream without a final frame is resent;
 * after the last, the turn is left to the reopen path, which settles it from its durable status.
 */
const MAX_TALK_RESENDS = 3;
// Local presentation wait: three 45 s tool windows plus Queue delivery/recovery slack.
// Expiry preserves the pending turn for reopening; it never cancels or resends a tool.
const TOOL_PRESENTATION_WAIT_MS = 180_000;

interface PendingTurn {
  readonly sessionId: string;
  readonly messageId: string;
  readonly text: string;
}
export type TurnSettled = { readonly reloaded: true };
/** Presentation callbacks of a turn; provisional text is never kept as truth. */
export interface TurnHooks {
  readonly onProvisional?: (text: string) => void;
  readonly onPhase?: (phase: string) => void;
  /** The turn's input message ID, once it is known (a new send or a resumed turn). */
  readonly onTurn?: (messageId: string) => void;
  /** The turn is being settled again after a reload or an interrupted stream. */
  readonly onRecovered?: () => void;
}
export interface ActivationSummary {
  readonly activationId: string;
  readonly sessionId: string;
  readonly status: string;
  readonly outcome: string;
}

const pendingKey = (sessionId: string) => `clockgrove.pending-turn.${sessionId}`;
function rememberPendingTurn(sessionId: string, turn: PendingTurn): void {
  try {
    sessionStorage.setItem(pendingKey(sessionId), JSON.stringify(turn));
  } catch {
    // Storage is a convenience for reconnecting; the durable turn does not depend on it.
  }
}
function forgetPendingTurn(sessionId: string, messageId: string): void {
  try {
    // A completed request can settle after this tab has already saved its next message.
    if (readPendingTurn(sessionId)?.messageId === messageId)
      sessionStorage.removeItem(pendingKey(sessionId));
  } catch {
    // See rememberPendingTurn.
  }
}
function readPendingTurn(sessionId: string): PendingTurn | undefined {
  try {
    const value = JSON.parse(
      sessionStorage.getItem(pendingKey(sessionId)) ?? "null",
    ) as Partial<PendingTurn> | null;
    return typeof value?.messageId === "string" && typeof value.text === "string"
      ? { sessionId, messageId: value.messageId, text: value.text }
      : undefined;
  } catch {
    return undefined;
  }
}

function tryDecode<T>(decode: (value: unknown) => T, value: unknown): T | undefined {
  try {
    return decode(value);
  } catch {
    return undefined;
  }
}

/** A refused playground request carrying the API's own message and refusal code. */
export class PlaygroundRefusal extends ApiRefusal {
  readonly detail: string;
  constructor(status: number, body: unknown) {
    super(status);
    const record =
      typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    const refusal = record.refusal as { code?: unknown } | undefined;
    const message = typeof record.message === "string" ? record.message : "Request refused";
    this.detail = typeof refusal?.code === "string" ? `${message} (${refusal.code})` : message;
  }
}

/** Coordinates authorized transport and transient intents; all read data/status live in Query. */
/** The runtime's journal window (`/v1/runtime/journal`), as the world debugger reads it. */
export interface DebuggerJournalPage {
  readonly journalHead: string;
  readonly events: readonly {
    readonly eventId: EventId;
    readonly type: string;
    readonly partitionSequence: string;
    readonly simulationTime: string;
    readonly recordedAt: string;
    readonly privacyClass: string;
    readonly commandId: string;
    readonly causationId: string | null;
    readonly effectiveActorId: string;
    readonly causalRootActionId: string;
    readonly ruleFiringId: string | null;
    readonly decisionTraceId: string | null;
  }[];
  readonly beforeSequence: string | null;
  readonly replay?:
    | {
        readonly status: "replayed";
        readonly to: string;
        readonly start: string;
        readonly eventsApplied: number;
        readonly stateHash: string;
        readonly revision: string;
        readonly simulationTime: string;
        readonly rainIntensity: number;
        readonly matchesLive?: boolean;
        readonly entities: readonly {
          readonly objectId: string;
          readonly locationId: string | null;
          readonly selectedAction: string | null;
        }[];
      }
    | { readonly status: "unavailable"; readonly to: string; readonly reason: string };
}

export class SceneSession {
  private intent = 0;
  // The input message IDs of the turns this tab is running now.
  private readonly runningTurns = new Set<string>();
  private selectionIntent = 0;
  private whyIntent = 0;
  private signInIntent = 0;
  private navigationIntent = 0;
  // A followed entity to select again once the handed-over scene projects it.
  private following: { readonly intent: number; readonly objectId: ObjectId } | undefined;
  // The signed-in session, held only in memory after the runtime accepted its directory read.
  private account: BrowserSession | undefined;
  private directoryKey: DirectoryQueryKey = ["living-scene", "directory", 0];
  private directoryObserver: QueryObserver<WorldDirectory> | undefined;
  private credential: string | undefined;
  private selected: ObjectId | undefined;
  private entry: RecordedWhyEntry | undefined;
  private viewIntent = 0;
  private viewOpen = false;
  private viewKey: ViewTraceQueryKey = ["living-scene", "view-trace", 0, undefined, 0, false];
  private viewObserver: QueryObserver<ClientViewTrace> | undefined;
  private selectionKey: EntityQueryKey = [
    "living-scene",
    "entity",
    0,
    undefined,
    0,
    undefined,
    undefined,
  ];
  private whyKey: WhyQueryKey = ["living-scene", "why", 0, undefined, 0, undefined, 0, undefined];
  private observation: SceneProjectionClient | undefined;
  private retirement: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private publishing = false;
  readonly queries = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  // Active observers retain only current queries, including for non-React consumers.
  private readonly projectionObserver = new QueryObserver(this.queries, {
    queryKey: sceneProjectionKey,
    queryFn: skipToken,
    initialData: emptyScene,
  });
  private selectionObserver: QueryObserver<EntitySelection> | undefined;
  private whyObserver: QueryObserver<RecordedWhy> | undefined;
  private flashbackIntent = 0;
  private flashbackEntry: FlashbackEntry | undefined;
  private flashbackKey: FlashbackQueryKey = [
    "living-scene",
    "flashback",
    0,
    undefined,
    0,
    undefined,
  ];
  private flashbackObserver: QueryObserver<Flashback> | undefined;
  private marksKey: MarksQueryKey = ["living-scene", "marks", 0, undefined, 0, undefined];
  private marksObserver: QueryObserver<FlashbackMarks> | undefined;
  private zoneMarksIntent = 0;
  private zoneMarksKey: ZoneMarksQueryKey = [
    "living-scene",
    "zone-marks",
    0,
    undefined,
    0,
    undefined,
  ];
  private zoneMarksObserver: QueryObserver<FlashbackMarks> | undefined;
  constructor(
    private readonly origin: string,
    private readonly resetView: () => void,
    private readonly openScene: SceneSocketFactory = (scope, credential) =>
      sceneSocket(scope, credential, origin),
    private readonly authentication: BrowserAuthenticationPort = localSessionAuthentication,
    private readonly reselectView: (objectId: ObjectId) => void = () => undefined,
    private readonly resetViewed: () => void = () => undefined,
  ) {
    this.projectionObserver.subscribe(() => this.notify());
  }
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private notify(): void {
    if (this.publishing) return;
    for (const listener of this.listeners) listener();
  }
  readonly getSnapshot = (): SceneStateProjection =>
    this.queries.getQueryData<SceneStateProjection>(sceneProjectionKey) ?? emptyScene;
  /** Operator requests retain the authenticated session and never persist entered credentials. */
  async mcpRequest<T>(scope: BrowserScope, operation: string, payload: object = {}): Promise<T> {
    const credential = this.account?.credential;
    if (!credential) throw new ApiRefusal(401);
    const response = await fetch(new URL(`/v1/runtime/mcp/${operation}`, this.origin), {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({
        ...scope,
        ...payload,
        commandId: crypto.randomUUID(),
        issuedAt: new Date().toISOString(),
      }),
    });
    const result: unknown = await response.json();
    if (!response.ok) {
      const code =
        typeof result === "object" && result !== null && "error" in result
          ? result.error
          : undefined;
      throw new Error(
        typeof code === "string" && /^[a-z_]+$/.test(code) ? code : "MCP request refused",
      );
    }
    return result as T;
  }
  async playgroundRequest<T>(route: string, payload: object = {}): Promise<T> {
    const credential = this.account?.credential;
    if (!credential) throw new ApiRefusal(401);
    const response = await fetch(new URL(`/playground/v1/${route}`, this.origin), {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    let result: unknown;
    try {
      result = await response.json();
    } catch {
      throw new ApiRefusal(response.ok ? 502 : response.status);
    }
    if (!response.ok) throw new PlaygroundRefusal(response.status, result);
    return result as T;
  }
  async effectRequest<T>(operation: string, payload: object = {}): Promise<T> {
    const scope = this.getSnapshot().scope;
    const credential = this.account?.credential;
    if (!scope || !credential) throw new Error("Effect controls unavailable");
    const response = await fetch(new URL(`/v1/runtime/effects/${operation}`, this.origin), {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ ...scope, ...payload, commandId: crypto.randomUUID() }),
    });
    if (!response.ok) throw new Error("Effect controls unavailable");
    return response.json() as Promise<T>;
  }
  readonly getDirectoryKey = (): DirectoryQueryKey => this.directoryKey;
  readonly getSelectionKey = (): EntityQueryKey => this.selectionKey;
  readonly getWhyKey = (): WhyQueryKey => this.whyKey;
  readonly getViewTraceKey = (): ViewTraceQueryKey => this.viewKey;
  readonly getMarksKey = (): MarksQueryKey => this.marksKey;
  readonly getZoneMarksKey = (): ZoneMarksQueryKey => this.zoneMarksKey;
  readonly getFlashbackKey = (): FlashbackQueryKey => this.flashbackKey;
  /** The observation intent fences world-status results: a replaced observation changes it. */
  readonly getIntent = (): number => this.intent;
  /**
   * The observed space's canonical clock and material feed, under the scene's observe grant. A
   * refusal leaves the HUD unavailable; authorization loss is the scene socket's to report.
   */
  async readWorldStatus(
    intent: number,
    scope: BrowserScope,
    signal: AbortSignal,
  ): Promise<WorldStatus> {
    const credential = this.credential;
    if (intent !== this.intent || !credential) throw new ApiRefusal(409);
    return this.readObservation(
      "/v1/runtime/world-status",
      credential,
      scope,
      signal,
      decodeWorldStatus,
    );
  }
  /**
   * A routed world's readiness under the signed-in session. The runtime answers a world that is
   * not ready with 409 `world_not_ready` and its provisioning state; any other refusal is kept.
   */
  async readWorldReadiness(scope: BrowserScope, signal: AbortSignal): Promise<WorldReadiness> {
    const credential = this.account?.credential;
    if (!credential) throw new ApiRefusal(401);
    let response: Response;
    try {
      response = await fetch(new URL("/v1/runtime/world-readiness", this.origin), {
        method: "POST",
        signal,
        cache: "no-store",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ version: 1, ...scope }),
      });
    } catch {
      measure("client_errors", "query");
      throw new ApiRefusal(503);
    }
    // A refusal (a world the principal may not observe, an expired session) is the arrival's
    // answer, not a client error: it is returned unmeasured, as the directory's refusal is.
    if (response.status !== 200 && response.status !== 409) throw new ApiRefusal(response.status);
    try {
      return decodeWorldReadiness(await response.json());
    } catch {
      measure("client_errors", "query");
      throw new ApiRefusal(503);
    }
  }
  /** Reads the directory again with the signed-in session, once a routed world became ready. */
  refreshDirectory(): void {
    const credential = this.account?.credential;
    if (!credential) return;
    void this.queries
      .fetchQuery({
        queryKey: this.directoryKey,
        queryFn: ({ signal }) =>
          this.readRuntime(
            "/v1/runtime/world-directory",
            credential,
            { version: 1 },
            signal,
            decodeWorldDirectory,
          ),
      })
      // A refusal is the directory query's displayed outcome.
      .catch(() => undefined);
  }
  readonly getSelectionSnapshot = () =>
    selectionProjection(
      this.selected,
      this.queries.getQueryState<EntitySelection>(this.selectionKey),
    );
  readonly getMarksSnapshot = () =>
    marksProjection(this.selected, this.queries.getQueryState<FlashbackMarks>(this.marksKey));
  readonly getZoneMarksSnapshot = () =>
    marksProjection(
      this.zoneMarksKey[5],
      this.queries.getQueryState<FlashbackMarks>(this.zoneMarksKey),
    );
  readonly getWhySnapshot = () =>
    whyProjection(this.entry, this.queries.getQueryState<RecordedWhy>(this.whyKey));
  readonly getFlashbackSnapshot = () =>
    flashbackProjection(
      this.flashbackEntry,
      this.queries.getQueryState<Flashback>(this.flashbackKey),
    );
  readonly getViewTraceSnapshot = () =>
    viewTraceProjection(this.viewOpen, this.queries.getQueryState<ClientViewTrace>(this.viewKey));
  async inspectRecordedWhy(signal: AbortSignal): Promise<string> {
    const { scope } = this.getSnapshot();
    const credential = this.credential;
    const commandId = this.getWhySnapshot().value?.commandId;
    const intent = this.intent;
    const whyIntent = this.whyIntent;
    if (!scope || !credential || !commandId) return "Inspector unavailable.";
    const response = await fetch(new URL("/v1/runtime/causal-chain", this.origin), {
      method: "POST",
      signal,
      cache: "no-store",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ schemaVersion: 1, ...scope, commandId }),
    });
    if (intent !== this.intent || whyIntent !== this.whyIntent) throw new ApiRefusal(409);
    if (response.status === 403)
      return "Inspector denied. This session lacks inspection authority.";
    if (!response.ok) return "Inspector unavailable.";
    const field = (node: unknown, key: string): unknown =>
      Array.isArray(node) && node.length === 2 && node[0] === "record" && Array.isArray(node[1])
        ? node[1].find(
            (pair: unknown) => Array.isArray(pair) && pair.length === 2 && pair[0] === key,
          )?.[1]
        : undefined;
    const text = (node: unknown): string | undefined =>
      Array.isArray(node) &&
      node.length === 2 &&
      node[0] === "string" &&
      typeof node[1] === "string"
        ? node[1]
        : undefined;
    const receipt = field(await response.json(), "receipt");
    const id = text(field(receipt, "commandId"));
    const status = text(field(receipt, "status"));
    if (signal.aborted || intent !== this.intent || whyIntent !== this.whyIntent)
      throw new ApiRefusal(409);
    return id === commandId && COMMAND_RECEIPT_STATUSES.some((known) => known === status)
      ? `Inspector command ${id}: ${status}.`
      : "Inspector unavailable.";
  }

  explain(commandId: CommandId | undefined): void {
    const action = this.getSelectionSnapshot().value?.history.actions.find(
      (candidate) => candidate.commandId === commandId,
    );
    if (commandId && action) measure("inspector_traversal", "command");
    this.trace(commandId && action ? { commandId } : undefined);
  }
  /**
   * Starts from a command the member's own conversation receipt names, whether or not the selected
   * entity's history lists it; the runtime still authorizes the read.
   */
  explainReceipt(commandId: CommandId): void {
    this.trace({ commandId });
  }
  /** Starts from an event the current world-status feed shows. */
  explainEvent(eventId: EventId): void {
    const feed = this.queries
      .getQueriesData<WorldStatus>({ queryKey: ["living-scene", "status", this.intent] })
      .flatMap(([, status]) => status?.feed ?? []);
    const listed = feed.some((item) => item.sourceEventIds.includes(eventId));
    if (listed) measure("inspector_traversal", "event");
    this.trace(listed ? { eventId } : undefined);
  }
  /** Starts from a schedule row the loaded Why lists. */
  explainSchedule(scheduleId: string, idempotencyKey: string): void {
    const listed = this.getWhySnapshot().value?.schedules.some(
      (row) => row.scheduleId === scheduleId && row.idempotencyKey === idempotencyKey,
    );
    if (listed) measure("inspector_traversal", "schedule");
    this.trace(listed ? { scheduleId, idempotencyKey } : undefined);
  }
  private trace(entry: RecordedWhyEntry | undefined): void {
    ++this.whyIntent;
    this.whyObserver?.destroy();
    this.whyObserver = undefined;
    void this.queries.cancelQueries({ queryKey: this.whyKey, exact: true });
    this.queries.removeQueries({ queryKey: this.whyKey, exact: true });
    const scope = this.getSnapshot().scope;
    this.entry = entry && this.credential && scope ? entry : undefined;
    this.whyKey = [
      "living-scene",
      "why",
      this.intent,
      scope,
      this.whyIntent,
      this.selected,
      this.selectionIntent,
      this.entry,
    ];
    if (this.entry && this.credential && scope) {
      this.whyObserver = new QueryObserver<RecordedWhy>(this.queries, {
        queryKey: this.whyKey,
        queryFn: skipToken,
      });
      this.whyObserver.subscribe(() => this.notify());
      void this.readWhy(this.whyIntent, this.intent, this.credential, {
        version: 1,
        ...scope,
        ...this.entry,
      });
    }
    this.notify();
  }
  /**
   * Issue 273: opens a flashback of one journaled event or command in the observed space, replacing
   * any open one; no entry closes it. `objectId` follows an actor along "and before that…". The
   * runtime authorizes the entry under the scene's own observe grant.
   */
  flashback(entry: FlashbackEntry | undefined, objectId?: ObjectId): void {
    ++this.flashbackIntent;
    this.flashbackObserver?.destroy();
    this.flashbackObserver = undefined;
    void this.queries.cancelQueries({ queryKey: this.flashbackKey, exact: true });
    this.queries.removeQueries({ queryKey: this.flashbackKey, exact: true });
    const scope = this.getSnapshot().scope;
    const credential = this.credential;
    this.flashbackEntry = entry && credential && scope ? entry : undefined;
    this.flashbackKey = [
      "living-scene",
      "flashback",
      this.intent,
      scope,
      this.flashbackIntent,
      this.flashbackEntry,
    ];
    if (this.flashbackEntry && credential && scope) {
      const { flashbackIntent, intent, flashbackKey } = this;
      const request: FlashbackRequest =
        "eventId" in this.flashbackEntry
          ? { version: 1, ...scope, eventId: this.flashbackEntry.eventId }
          : {
              version: 1,
              ...scope,
              commandId: this.flashbackEntry.commandId,
              ...(objectId === undefined ? {} : { objectId }),
            };
      const asked = this.flashbackEntry;
      this.flashbackObserver = new QueryObserver<Flashback>(this.queries, {
        queryKey: flashbackKey,
        queryFn: skipToken,
      });
      this.flashbackObserver.subscribe(() => this.notify());
      void this.queries
        .fetchQuery({
          queryKey: flashbackKey,
          staleTime: 0,
          queryFn: async ({ signal }) => {
            const value = await this.readObservation(
              "/v1/runtime/flashback",
              credential,
              request,
              signal,
              decodeFlashback,
            );
            if (!answersFlashback(asked, value)) throw new ApiRefusal(403);
            return value;
          },
        })
        .catch((error) => {
          if (flashbackIntent === this.flashbackIntent && intent === this.intent)
            this.refuseAuthorization(error);
        });
    }
    this.notify();
  }
  /** The viewer's own view traced: the web joins with no interest beyond the viewed space. */
  traceView(open: boolean): void {
    if (open) measure("inspector_traversal", "view");
    ++this.viewIntent;
    this.viewObserver?.destroy();
    this.viewObserver = undefined;
    void this.queries.cancelQueries({ queryKey: this.viewKey, exact: true });
    this.queries.removeQueries({ queryKey: this.viewKey, exact: true });
    const scope = this.getSnapshot().scope;
    const credential = this.credential;
    this.viewOpen = open && credential !== undefined && scope !== undefined;
    this.viewKey = [
      "living-scene",
      "view-trace",
      this.intent,
      scope,
      this.viewIntent,
      this.viewOpen,
    ];
    if (this.viewOpen && credential && scope) {
      const { viewIntent, intent, viewKey } = this;
      const request: ClientViewTraceRequest = {
        version: 1,
        ...scope,
        interest: { selection: null, conversation: false, operator: false },
      };
      this.viewObserver = new QueryObserver<ClientViewTrace>(this.queries, {
        queryKey: viewKey,
        queryFn: skipToken,
      });
      this.viewObserver.subscribe(() => this.notify());
      void this.queries
        .fetchQuery({
          queryKey: viewKey,
          staleTime: 0,
          queryFn: ({ signal }) =>
            this.readObservation(
              "/v1/runtime/view-trace",
              credential,
              request,
              signal,
              decodeClientViewTrace,
            ),
        })
        .catch((error) => {
          if (viewIntent === this.viewIntent && intent === this.intent)
            this.refuseAuthorization(error);
        });
    }
    this.notify();
  }
  private async readRuntime<T>(
    endpoint:
      | "/v1/runtime/entity"
      | "/v1/runtime/flashback"
      | "/v1/runtime/flashback/marks"
      | "/v1/runtime/view-trace"
      | "/v1/runtime/why"
      | "/v1/runtime/world-directory"
      | "/v1/runtime/world-status",
    credential: string,
    body: object,
    signal: AbortSignal,
    decode: (value: unknown) => T,
  ): Promise<T> {
    try {
      const response = await fetch(new URL(endpoint, this.origin), {
        method: "POST",
        signal,
        cache: "no-store",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new ApiRefusal(response.status);
      return decode(await response.json());
    } catch (error) {
      measure("client_errors", "query");
      // Query retains only public status, never transport or decoder diagnostics.
      throw new ApiRefusal(error instanceof ApiRefusal ? error.status : 503);
    }
  }
  private async readObservation<T extends BrowserScope>(
    endpoint:
      | "/v1/runtime/entity"
      | "/v1/runtime/flashback"
      | "/v1/runtime/flashback/marks"
      | "/v1/runtime/view-trace"
      | "/v1/runtime/why"
      | "/v1/runtime/world-status",
    credential: string,
    request: BrowserScope,
    signal: AbortSignal,
    decode: (value: unknown) => T,
  ): Promise<T> {
    const value = await this.readRuntime(
      endpoint,
      credential,
      { version: 1, ...request },
      signal,
      decode,
    );
    if (!sameSceneScope(request, value)) throw new ApiRefusal(403);
    return value;
  }
  /** Verifies the credential only through the runtime's directory read, once per sign-in. */
  async signIn(credential: string): Promise<void> {
    this.signOut();
    const intent = this.signInIntent;
    const queryKey = this.directoryKey;
    this.directoryObserver = new QueryObserver<WorldDirectory>(this.queries, {
      queryKey,
      queryFn: skipToken,
    });
    this.directoryObserver.subscribe(() => this.notify());
    try {
      await this.queries.fetchQuery({
        queryKey,
        staleTime: Number.POSITIVE_INFINITY,
        queryFn: async ({ signal }) => {
          const session = await this.authentication.signIn(credential);
          const directory = await this.readRuntime(
            "/v1/runtime/world-directory",
            session.credential,
            { version: 1 },
            signal,
            decodeWorldDirectory,
          );
          // Published with the directory, so an authorized entry always has its session.
          if (intent === this.signInIntent) this.account = session;
          return directory;
        },
      });
    } catch (error) {
      if (intent !== this.signInIntent) return;
      // A refusal is the directory query's displayed outcome; anything else propagates.
      if (!(error instanceof ApiRefusal)) throw error;
    }
  }
  private forget(): void {
    const intent = ++this.signInIntent;
    this.account = undefined;
    this.directoryObserver?.destroy();
    this.directoryObserver = undefined;
    void this.queries.cancelQueries({ queryKey: this.directoryKey, exact: true });
    this.queries.removeQueries({ queryKey: this.directoryKey, exact: true });
    this.directoryKey = ["living-scene", "directory", intent];
    this.notify();
  }
  /** Discards the session and its directory, retiring observation, selection and Why. */
  signOut(): void {
    this.forget();
    if (this.getSnapshot().status !== "signed out") this.replace(undefined, undefined);
  }
  /** Observes a directory entry with the signed-in session, or retires observation. */
  open(entry: WorldDirectoryEntry | undefined): void {
    const credential = this.account?.credential;
    if (entry && credential) {
      const { tenantId, worldId, timelineId, spaceId } = entry;
      this.replace(credential, { tenantId, worldId, timelineId, spaceId });
    } else if (this.getSnapshot().scope) this.replace(undefined, undefined);
  }
  private async readWhy(
    whyIntent: number,
    intent: number,
    credential: string,
    request: RecordedWhyRequest,
  ): Promise<void> {
    try {
      await this.queries.fetchQuery({
        queryKey: this.whyKey,
        staleTime: 0,
        queryFn: async ({ signal }) => {
          const expandedRequest: RecordedWhyRequest = { ...request, includeResourceCauses: true };
          const value = await this.readObservation(
            "/v1/runtime/why",
            credential,
            expandedRequest,
            signal,
            decodeRecordedWhy,
          );
          if (!answers(request, value)) throw new ApiRefusal(403);
          return value;
        },
      });
    } catch (error) {
      if (whyIntent !== this.whyIntent || intent !== this.intent) return;
      this.refuseAuthorization(error);
    }
  }
  /**
   * Asks the runtime to change the viewed space; the answer is dropped once scope or navigation
   * moved on. A transport or server failure is "failed", not a disposition: the server decided
   * nothing, so the selection stays.
   */
  async changeViewedSpace(
    targetSpaceId: SpaceId,
  ): Promise<FollowDisposition | "changed" | "failed" | undefined> {
    const scope = this.getSnapshot().scope;
    const credential = this.credential;
    if (!scope || !credential) return undefined;
    const intent = this.intent;
    const navigation = ++this.navigationIntent;
    const selected = this.selected;
    const stale = () => intent !== this.intent || navigation !== this.navigationIntent;
    let response: Response;
    try {
      response = await fetch(new URL("/v1/runtime/viewed-space", this.origin), {
        method: "POST",
        cache: "no-store",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({
          type: "change_viewed_space",
          requestId: crypto.randomUUID(),
          scope,
          targetSpaceId,
          ...(selected ? { selectedEntityId: selected } : {}),
        }),
      });
    } catch {
      return stale() ? undefined : "failed";
    }
    if (stale()) return undefined;
    if (response.status === 401 || response.status === 403) {
      this.refuseAuthorization(new ApiRefusal(response.status));
      return undefined;
    }
    if (response.status === 204) return "changed";
    let disposition: FollowDisposition;
    try {
      if (response.status !== 200) throw new ApiRefusal(response.status);
      disposition = decodeFollowDisposition(await response.json());
    } catch {
      return stale() ? undefined : "failed";
    }
    if (stale()) return undefined;
    if (
      disposition.disposition === "followed" ||
      disposition.disposition === "stayed_within_space"
    ) {
      if (disposition.disposition === "followed" && !sameSceneScope(disposition.scope, scope)) {
        this.replace(credential, disposition.scope);
        this.following = { intent: this.intent, objectId: disposition.selectedEntityId };
      }
      return disposition;
    }
    this.dropSelection();
    return disposition;
  }
  /**
   * Offers one unit of a resource as a typed Influence intent. The server resolves attribution; a
   * rejected receipt is still a receipt, while a body that is not one means refusal before intent.
   */
  async influence(
    objectId: ObjectId,
    resourceKind: string,
  ): Promise<InfluenceReceipt | { readonly refused: string }> {
    const answer = await this.postInteraction("/v1/runtime/influence", {
      intentId: crypto.randomUUID(),
      objectId,
      // The intent is proposed against the revision this observer saw.
      expectedRevision: this.getSnapshot().projection?.revision.toString(),
      resourceKind,
    });
    const receipt =
      answer.body === undefined ? undefined : tryDecode(decodeInfluenceReceipt, answer.body);
    measure("interaction_outcome", outcomeOf(answer.status, receipt?.status === "committed"));
    if (!receipt) return { refused: answer.refused };
    if (receipt.status === "committed") this.refreshSelection();
    return receipt;
  }
  /** An explicit public line: the only way an actor speaks aloud. */
  async say(actorId: ObjectId, text: string): Promise<SayReceipt | { readonly refused: string }> {
    const answer = await this.postInteraction("/v1/runtime/say", {
      messageId: crypto.randomUUID(),
      actorId,
      text,
    });
    const receipt =
      answer.status === 200 && answer.body !== undefined
        ? tryDecode(decodeSayReceipt, answer.body)
        : undefined;
    measure("interaction_outcome", outcomeOf(answer.status, receipt !== undefined));
    return receipt ?? { refused: answer.refused };
  }
  /**
   * A private message in a stored session; the answer is part of its durable transcript. Streamed
   * deltas are only shown through `hooks`; a stream that ends early is settled from the durable
   * turn status and resumed by resending the same message ID, never from the tokens.
   */
  talk(
    sessionId: string,
    text: string,
    hooks: TurnHooks = {},
  ): Promise<TalkReceipt | TurnSettled | { readonly refused: string }> {
    return this.runTurn({ sessionId, messageId: crypto.randomUUID(), text }, hooks, false);
  }
  /** Settles the turn this browser remembers for a session, if any (a reload mid-turn). */
  async resumeTurn(
    sessionId: string,
    hooks: TurnHooks = {},
  ): Promise<TurnSettled | { readonly refused: string } | undefined> {
    const pending = readPendingTurn(sessionId);
    // A turn this tab is still running (a send racing its conversation's load) is not recovered.
    if (!pending || this.runningTurns.has(pending.messageId)) return undefined;
    hooks.onTurn?.(pending.messageId);
    const status = await this.turnStatus(sessionId, pending.messageId);
    if ("refused" in status) {
      if (status.refused !== "turn_not_found") return status;
      // Status can overtake the initial send before its durable turn is accepted.
      const result = await this.runTurn(pending, hooks, true);
      return "refused" in result ? result : { reloaded: true };
    }
    if (status.phase === "completed") {
      forgetPendingTurn(sessionId, pending.messageId);
      return { reloaded: true };
    }
    if (status.phase === "cancelled") {
      forgetPendingTurn(sessionId, pending.messageId);
      return { refused: "turn_cancelled" };
    }
    if (TERMINAL_TURN_PHASES.includes(status.phase)) {
      forgetPendingTurn(sessionId, pending.messageId);
      return {
        refused: `Reply ${status.phase}${status.outcomeCode ? `: ${status.outcomeCode}` : ""}`,
      };
    }
    hooks.onRecovered?.();
    hooks.onPhase?.(status.phase);
    const result = await this.runTurn(pending, hooks, true);
    return "refused" in result ? result : { reloaded: true };
  }
  /** Whether this tab left a turn of the session in flight (a reload mid-turn). */
  hasPendingTurn(sessionId: string): boolean {
    return readPendingTurn(sessionId) !== undefined;
  }
  turnStatus(sessionId: string, messageId: string) {
    return this.conversationCall(
      "/v1/runtime/turns/status",
      { sessionId, messageId },
      decodeTurnStatus,
    );
  }
  cancelTurn(sessionId: string, messageId: string) {
    return this.conversationCall(
      "/v1/runtime/turns/cancel",
      { sessionId, messageId },
      decodeTurnStatus,
    );
  }
  /** Whether this session's role may read run evidence; the server's role check decides. */
  async runAccess(sessionId: string): Promise<boolean> {
    const answer = await this.postInteraction("/v1/runtime/runs/search", { sessionId, limit: 1 });
    return answer.status === 200;
  }
  /**
   * Whether the runtime-state read, the owner's evidence route, admits this session: `allowed` on 200,
   * `denied` on 401 or 403, otherwise the refusal (rate limit, unavailable runtime) to retry.
   */
  async debuggerAccess(): Promise<"allowed" | "denied" | { readonly unavailable: string }> {
    const answer = await this.ownerRead("/v1/runtime/runtime-state", {});
    if (answer.status === 200) return "allowed";
    if (answer.status === 401 || answer.status === 403) return "denied";
    return { unavailable: answer.refused };
  }
  /** One window of the space's journal, newest first, and optionally a replay to one position. */
  async readJournal(
    options: { readonly beforeSequence?: string; readonly replayTo?: string } = {},
  ): Promise<DebuggerJournalPage | { readonly refused: string }> {
    const answer = await this.ownerRead("/v1/runtime/journal", options);
    const page = answer.body as DebuggerJournalPage | undefined;
    if (answer.status !== 200 || !Array.isArray(page?.events)) return { refused: answer.refused };
    return page;
  }
  /** An owner inspection read (`schemaVersion` 1 and the scope) under the signed-in credential. */
  private async ownerRead(
    endpoint: "/v1/runtime/runtime-state" | "/v1/runtime/journal",
    body: object,
  ): Promise<{ status: number; body: unknown; refused: string }> {
    const scope = this.getSnapshot().scope;
    const credential = this.account?.credential;
    if (!scope || !credential) return { status: 401, body: undefined, refused: "not signed in" };
    try {
      const response = await fetch(new URL(endpoint, this.origin), {
        method: "POST",
        cache: "no-store",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ schemaVersion: 1, ...scope, ...body }),
      });
      const json: unknown = await response.json().catch(() => undefined);
      const error = (json as { error?: unknown } | undefined)?.error;
      if (error === "world_mode_refused") this.refreshWorldStatus();
      return {
        status: response.status,
        body: json,
        refused: typeof error === "string" ? error : `status ${response.status}`,
      };
    } catch {
      return { status: 0, body: undefined, refused: "runtime unavailable" };
    }
  }
  /** Reads the Recorded Why of an event without opening the Why panel. */
  async readEventWhy(eventId: EventId): Promise<RecordedWhy> {
    const scope = this.getSnapshot().scope;
    const credential = this.credential;
    if (!scope || !credential) throw new ApiRefusal(401);
    const request: RecordedWhyRequest = { version: 1, ...scope, eventId };
    const value = await this.readObservation(
      "/v1/runtime/why",
      credential,
      request,
      new AbortController().signal,
      decodeRecordedWhy,
    );
    if (!answers(request, value)) throw new ApiRefusal(403);
    return value;
  }
  /** Reads an entity's selection without selecting it; `cursor` pages its history back. */
  async readEntity(
    objectId: ObjectId,
    cursor?: EntitySelectionRequest["cursor"],
  ): Promise<EntitySelection> {
    const scope = this.getSnapshot().scope;
    const credential = this.credential;
    if (!scope || !credential) throw new ApiRefusal(401);
    const value = await this.readObservation(
      "/v1/runtime/entity",
      credential,
      { ...scope, objectId, ...(cursor ? { cursor } : {}) } as EntitySelectionRequest,
      new AbortController().signal,
      decodeEntitySelection,
    );
    if (value.objectId !== objectId) throw new ApiRefusal(403);
    return value;
  }
  /** The scene's recent runs, newest page first; the server's role check decides access. */
  async searchRuns(limit: number): Promise<readonly RunSummary[] | { readonly refused: string }> {
    const answer = await this.postInteraction("/v1/runtime/runs/search", { limit });
    const runs = (answer.body as { runs?: unknown } | undefined)?.runs;
    if (answer.status !== 200 || !Array.isArray(runs)) return { refused: answer.refused };
    return runs.filter(
      (run): run is RunSummary =>
        typeof run?.runId === "string" &&
        typeof run.status === "string" &&
        typeof run.model === "string",
    );
  }
  inspectRun(runId: string) {
    return this.conversationCall("/v1/runtime/runs/inspect", { runId }, decodeRunWalk);
  }
  async inspectActivations(
    actorId: ObjectId,
  ): Promise<readonly ActivationSummary[] | { readonly refused: string }> {
    // Activation routes take the scope as one nested field.
    const answer = await this.postInteraction("/v1/runtime/activations/inspect", { actorId }, true);
    const list = (answer.body as { activations?: unknown } | undefined)?.activations;
    if (answer.status !== 200 || !Array.isArray(list)) return { refused: answer.refused };
    return list.flatMap((item: Record<string, unknown>) =>
      typeof item?.activationId === "string" &&
      typeof item.sessionId === "string" &&
      typeof item.status === "string" &&
      typeof item.outcome === "string"
        ? [
            {
              activationId: item.activationId,
              sessionId: item.sessionId,
              status: item.status,
              outcome: item.outcome,
            },
          ]
        : [],
    );
  }
  /** Undefined when the server withheld grants: the person is not an operator. */
  async actorGrants(
    actorId: ObjectId,
  ): Promise<ActorGrants | undefined | { readonly refused: string }> {
    const answer = await this.postInteraction("/v1/runtime/activations/inspect", { actorId }, true);
    if (answer.status !== 200)
      return answer.status === 403 ? undefined : { refused: answer.refused };
    return decodeActorGrants(answer.body);
  }
  async revokeCapability(
    actorId: ObjectId,
    capability: string,
  ): Promise<ActorGrants | { readonly refused: string }> {
    const current = await this.actorGrants(actorId);
    if (!current) return { refused: "not permitted" };
    if ("refused" in current) return current;
    if (!current.policyOwned) return { refused: "activation_not_found" };
    const { allowModel, modelBudget, revokedCapabilities } = current.policy;
    const answer = await this.postInteraction(
      "/v1/runtime/activations/configure",
      {
        actorId,
        policy: {
          allowModel,
          modelBudget,
          revokedCapabilities: [...new Set([...revokedCapabilities, capability])],
        },
      },
      true,
    );
    if (answer.status !== 200) return { refused: answer.refused };
    // Configure answers the policy; the grants and their revocations come from inspect.
    return (await this.actorGrants(actorId)) ?? { refused: "not permitted" };
  }
  private async runTurn(
    turn: PendingTurn,
    hooks: TurnHooks,
    recovered: boolean,
  ): Promise<TalkReceipt | TurnSettled | { readonly refused: string }> {
    this.runningTurns.add(turn.messageId);
    try {
      return await this.settleTurn(turn, hooks, recovered);
    } finally {
      this.runningTurns.delete(turn.messageId);
    }
  }
  private async settleTurn(
    turn: PendingTurn,
    hooks: TurnHooks,
    recovered: boolean,
  ): Promise<TalkReceipt | TurnSettled | { readonly refused: string }> {
    rememberPendingTurn(turn.sessionId, turn);
    hooks.onTurn?.(turn.messageId);
    if (recovered) hooks.onRecovered?.();
    let resumed = recovered;
    for (let resend = 0; resend <= MAX_TALK_RESENDS; ++resend) {
      let provisional = "";
      let usedTool = false;
      let startedCallId: string | undefined;
      const outcome = await this.streamTalk(
        turn,
        (delta) => {
          provisional += delta;
          hooks.onProvisional?.(provisional);
        },
        (phase, callId) => {
          if (phase === "tool_waiting" || phase === "tool_using" || phase === "approval_waiting") {
            usedTool = true;
            startedCallId = phase === "tool_using" ? callId : undefined;
          }
          hooks.onPhase?.(phase);
        },
      );
      hooks.onProvisional?.("");
      if (outcome.kind !== "interrupted") {
        forgetPendingTurn(turn.sessionId, turn.messageId);
        measure("interaction_outcome", outcomeOf(outcome.status, outcome.kind === "receipt"));
        if (outcome.kind === "refused") return { refused: outcome.error };
        return resumed ? { reloaded: true } : outcome.receipt;
      }
      resumed = true;
      // A tool turn's stream ends by design once the tool takes over; that is not a recovery.
      if (usedTool) return this.waitForToolTurn(turn, hooks, startedCallId);
      const status = await this.turnStatus(turn.sessionId, turn.messageId);
      // A durable approval wait is where the stream hands off too; only another phase recovers.
      if (!("refused" in status) && status.phase === "approval_waiting") {
        hooks.onPhase?.(status.phase);
        return this.waitForToolTurn(turn, hooks, undefined);
      }
      hooks.onRecovered?.();
      if (!("refused" in status)) {
        hooks.onPhase?.(status.phase);
        if (status.phase === "completed") {
          forgetPendingTurn(turn.sessionId, turn.messageId);
          return { reloaded: true };
        }
        if (TERMINAL_TURN_PHASES.includes(status.phase)) {
          forgetPendingTurn(turn.sessionId, turn.messageId);
          return {
            refused:
              status.phase === "cancelled"
                ? "turn_cancelled"
                : (status.outcomeCode ?? status.phase),
          };
        }
      }
    }
    return { refused: "reply interrupted; it will resume when the conversation is reopened" };
  }
  private async waitForToolTurn(
    turn: PendingTurn,
    hooks: TurnHooks,
    startedCallId: string | undefined,
  ): Promise<TurnSettled | { readonly refused: string }> {
    const deadline = Date.now() + TOOL_PRESENTATION_WAIT_MS;
    const intent = this.intent;
    while (Date.now() < deadline && intent === this.intent) {
      const status = await this.turnStatus(turn.sessionId, turn.messageId);
      if (!("refused" in status)) {
        if (status.phase !== "tool_waiting" || status.toolCallId !== startedCallId)
          startedCallId = undefined;
        hooks.onPhase?.(
          status.phase === "tool_waiting" && startedCallId !== undefined
            ? "tool_using"
            : status.phase,
        );
        if (status.phase === "completed") {
          forgetPendingTurn(turn.sessionId, turn.messageId);
          return { reloaded: true };
        }
        if (TERMINAL_TURN_PHASES.includes(status.phase)) {
          forgetPendingTurn(turn.sessionId, turn.messageId);
          return {
            refused:
              status.phase === "cancelled"
                ? "turn_cancelled"
                : (status.outcomeCode ?? status.phase),
          };
        }
      } else if (status.refused !== "runtime unavailable") return status;
      // Same one-second cadence as native turn recovery; all reads remain canonical.
      await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
    }
    return { refused: "Tool research is still pending; reopen the conversation to resume." };
  }
  private async streamTalk(
    turn: PendingTurn,
    onDelta: (text: string) => void,
    onPhase: (phase: string, callId?: string) => void,
  ): Promise<
    | { kind: "receipt"; status: number; receipt: TalkReceipt }
    | { kind: "refused"; status: number; error: string }
    | { kind: "interrupted" }
  > {
    const scope = this.getSnapshot().scope;
    const credential = this.credential;
    if (!scope || !credential) return { kind: "refused", status: 0, error: "not signed in" };
    const intent = this.intent;
    try {
      const response = await fetch(new URL("/v1/runtime/talk", this.origin), {
        method: "POST",
        cache: "no-store",
        headers: {
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
          accept: "application/x-ndjson",
        },
        body: JSON.stringify({ version: 1, ...scope, ...turn }),
      });
      if (intent === this.intent && response.status === 401)
        this.refuseAuthorization(new ApiRefusal(401));
      if (!response.headers.get("content-type")?.includes("application/x-ndjson")) {
        const json: unknown = await response.json().catch(() => undefined);
        const receipt = response.status === 200 ? tryDecode(decodeTalkReceipt, json) : undefined;
        if (receipt) return { kind: "receipt", status: 200, receipt };
        const error = (json as { error?: unknown } | undefined)?.error;
        if (error === "turn_interrupted") return { kind: "interrupted" };
        if (error === "world_mode_refused") this.refreshWorldStatus();
        return {
          kind: "refused",
          status: response.status,
          error: typeof error === "string" ? error : `status ${response.status}`,
        };
      }
      const reader = response.body?.getReader();
      if (!reader) return { kind: "interrupted" };
      const decoder = new TextDecoder();
      let buffered = "";
      const read = (line: string) => {
        const frame = tryDecode(
          (value) => decodeTalkStreamFrame(value),
          (() => {
            try {
              return JSON.parse(line) as unknown;
            } catch {
              return undefined;
            }
          })(),
        );
        if (frame?.type === "delta") onDelta(frame.text);
        if (frame?.type === "tool")
          onPhase(
            frame.status === "queued"
              ? "tool_waiting"
              : frame.status === "using"
                ? "tool_using"
                : "tool_completed",
            frame.callId,
          );
        return frame;
      };
      for (;;) {
        const { done, value } = await reader.read();
        buffered += decoder.decode(value, { stream: !done });
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          const frame = line.trim() ? read(line) : undefined;
          if (frame?.type === "receipt")
            return { kind: "receipt", status: 200, receipt: frame.receipt };
          if (frame?.type === "refused")
            return { kind: "refused", status: frame.status, error: frame.error };
        }
        if (done) return { kind: "interrupted" };
      }
    } catch {
      return { kind: "interrupted" };
    }
  }
  private async conversationCall<T>(
    endpoint: ConversationEndpoint,
    body: object,
    decode: (value: unknown) => T,
  ): Promise<T | { readonly refused: string }> {
    const answer = await this.postInteraction(endpoint, body);
    const value =
      answer.status === 200 && answer.body !== undefined
        ? tryDecode(decode, answer.body)
        : undefined;
    return value ?? { refused: answer.refused };
  }
  listConversations(actorId: ObjectId) {
    return this.conversationCall(
      "/v1/runtime/conversations/list",
      { actorId },
      decodeConversationList,
    );
  }
  createConversation(actorId: ObjectId, title?: string) {
    return this.conversationCall(
      "/v1/runtime/conversations/create",
      { actorId, ...(title ? { title } : {}) },
      decodeConversationSession,
    );
  }
  readConversation(sessionId: string, afterSequence?: number) {
    return this.conversationCall(
      "/v1/runtime/conversations/read",
      { sessionId, ...(afterSequence ? { afterSequence } : {}) },
      decodeConversationTranscript,
    );
  }
  /** The session actor's offers; asking records each as shown (issue 329). */
  showOffers(sessionId: string) {
    return this.conversationCall(
      "/v1/runtime/conversations/offers",
      { sessionId },
      decodeOfferList,
    );
  }
  /** Records the choice of an offer shown in the session; checkout stays the developer's. */
  chooseOffer(sessionId: string, offerId: string) {
    return this.conversationCall(
      "/v1/runtime/conversations/offers/choose",
      { sessionId, offerId },
      decodeOfferChoice,
    );
  }
  /**
   * One page of the space's usage feed, oldest first after `after` (issue 329): the owner's
   * `runtime:world-inspect` and `operator_evidence`, which the server checks.
   */
  async readUsage(after?: string): Promise<UsagePage | { readonly refused: string }> {
    const answer = await this.postInteraction("/v1/runtime/usage/query", {
      limit: 100,
      ...(after === undefined ? {} : { after }),
    });
    const page = answer.body as UsagePage | undefined;
    if (answer.status !== 200 || !Array.isArray(page?.events)) return { refused: answer.refused };
    return page;
  }
  inspectConversationRun(sessionId: string, messageId: string) {
    return this.conversationCall(
      "/v1/runtime/runs/inspect",
      { sessionId, messageId },
      decodeRunWalk,
    );
  }
  titleConversation(sessionId: string, title: string) {
    return this.conversationCall(
      "/v1/runtime/conversations/title",
      { sessionId, title },
      decodeConversationSession,
    );
  }
  archiveConversation(sessionId: string, archived: boolean) {
    return this.conversationCall(
      "/v1/runtime/conversations/archive",
      { sessionId, archived },
      decodeConversationSession,
    );
  }
  async deleteConversation(sessionId: string): Promise<true | { readonly refused: string }> {
    const result = await this.conversationCall(
      "/v1/runtime/conversations/delete",
      { sessionId },
      (value) => {
        if ((value as { deleted?: unknown } | null)?.deleted !== true)
          throw new Error("not deleted");
        return true as const;
      },
    );
    return result;
  }
  private async postInteraction(
    endpoint:
      | "/v1/runtime/influence"
      | "/v1/runtime/say"
      | "/v1/runtime/talk"
      | ConversationEndpoint,
    body: object,
    nestedScope = false,
  ): Promise<{ status: number; body: unknown; refused: string }> {
    const scope = this.getSnapshot().scope;
    const credential = this.credential;
    if (!scope || !credential) return { status: 0, body: undefined, refused: "not signed in" };
    const intent = this.intent;
    try {
      const response = await fetch(new URL(endpoint, this.origin), {
        method: "POST",
        cache: "no-store",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify(
          nestedScope ? { version: 1, scope, ...body } : { version: 1, ...scope, ...body },
        ),
      });
      const json: unknown = await response.json().catch(() => undefined);
      if (intent === this.intent && response.status === 401)
        this.refuseAuthorization(new ApiRefusal(401));
      const error = (json as { error?: unknown } | undefined)?.error;
      if (error === "world_mode_refused") this.refreshWorldStatus();
      return {
        status: response.status,
        body: json,
        refused: typeof error === "string" ? error : `status ${response.status}`,
      };
    } catch {
      return { status: 0, body: undefined, refused: "runtime unavailable" };
    }
  }
  /**
   * A `world_mode_refused` answer means the world's mode changed, which writes no revision: the
   * shown status is read again now rather than at the next interval.
   */
  refreshWorldStatus(): void {
    void this.queries.invalidateQueries({ queryKey: worldStatusKeyPrefix });
  }
  private dropSelection(): void {
    this.select(undefined);
    this.resetView();
  }
  private refuseAuthorization(error: unknown): void {
    // Other failures remain in the query that owns them for the panel to display.
    if (error instanceof ApiRefusal && (error.status === 401 || error.status === 403))
      this.revoke();
  }
  private revoke(): void {
    this.forget();
    this.replace(undefined, undefined, true);
  }
  select(objectId: ObjectId | undefined): void {
    this.startSelection(objectId);
  }
  private startSelection(
    objectId: ObjectId | undefined,
    cursor?: EntitySelectionRequest["cursor"],
  ): void {
    // A Why opened from the feed or a schedule row is not the selection's: choosing an entity keeps
    // it, while clearing the selection (retirement, world change, sign-out) discards every Why.
    if (objectId === undefined || this.entry === undefined || "commandId" in this.entry)
      this.explain(undefined);
    ++this.selectionIntent;
    this.selectionObserver?.destroy();
    this.selectionObserver = undefined;
    void this.queries.cancelQueries({ queryKey: this.selectionKey, exact: true });
    this.queries.removeQueries({ queryKey: this.selectionKey, exact: true });
    this.marksObserver?.destroy();
    this.marksObserver = undefined;
    void this.queries.cancelQueries({ queryKey: this.marksKey, exact: true });
    this.queries.removeQueries({ queryKey: this.marksKey, exact: true });
    const state = this.getSnapshot();
    const projectable = state.scene?.entities.some((entity) => entity.objectId === objectId);
    this.selected =
      objectId && projectable && this.credential && state.scope ? objectId : undefined;
    this.selectionKey = [
      "living-scene",
      "entity",
      this.intent,
      state.scope,
      this.selectionIntent,
      this.selected,
      cursor,
    ];
    this.marksKey = [
      "living-scene",
      "marks",
      this.intent,
      state.scope,
      this.selectionIntent,
      this.selected,
    ];
    if (this.selected && this.credential && state.scope) {
      this.selectionObserver = new QueryObserver<EntitySelection>(this.queries, {
        queryKey: this.selectionKey,
        queryFn: skipToken,
      });
      this.selectionObserver.subscribe(() => this.notify());
      void this.readSelection(this.selectionIntent, this.intent, this.credential, {
        version: 1,
        ...state.scope,
        objectId: this.selected,
        ...(cursor ? { cursor } : {}),
      });
      this.marksObserver = new QueryObserver<FlashbackMarks>(this.queries, {
        queryKey: this.marksKey,
        queryFn: skipToken,
      });
      this.marksObserver.subscribe(() => this.notify());
    }
    this.notify();
  }
  refreshSelection(): void {
    this.select(this.selected);
  }
  earlierActions(): void {
    const value = this.getSelectionSnapshot().value;
    if (!value || value.history.beforeSequence === null) return;
    this.startSelection(value.objectId, {
      observedRevision: value.history.observedRevision,
      beforeSequence: value.history.beforeSequence,
    });
  }
  /**
   * Opens Why on the entity's newest recorded decision (an action flagged `decision`), paging back
   * through its history from the loaded page until one is found or the history ends. Answers
   * whether one was found.
   */
  async explainNewestDecision(selection: EntitySelection): Promise<boolean> {
    const scope = this.getSnapshot().scope;
    const credential = this.credential;
    const intent = this.intent;
    const selectionIntent = this.selectionIntent;
    let page = selection;
    for (;;) {
      const decision = page.history.actions.find((action) => action.decision === true);
      if (decision) {
        // A superseded selection or world opens nothing.
        if (intent !== this.intent || selectionIntent !== this.selectionIntent) return false;
        this.trace({ commandId: decision.commandId });
        return true;
      }
      if (page.history.beforeSequence === null || !scope || !credential) return false;
      page = await this.readObservation(
        "/v1/runtime/entity",
        credential,
        {
          ...scope,
          objectId: selection.objectId,
          cursor: {
            observedRevision: page.history.observedRevision,
            beforeSequence: page.history.beforeSequence,
          },
        } as EntitySelectionRequest,
        new AbortController().signal,
        decodeEntitySelection,
      );
    }
  }
  /**
   * Issue 273: reads the selected entity's marks once per selection key (`key`, if still current), when the selection panel
   * shows them (so a session without that panel sends no extra request). The selection's observer
   * creates the query idle and empty, so only a fetch already started or a settled answer skips it.
   */
  loadMarks(key: MarksQueryKey): void {
    const scope = this.getSnapshot().scope;
    const state = this.queries.getQueryState(this.marksKey);
    if (
      key !== this.marksKey ||
      !this.selected ||
      !this.credential ||
      !scope ||
      (state !== undefined &&
        (state.fetchStatus !== "idle" || state.dataUpdatedAt > 0 || state.errorUpdatedAt > 0))
    )
      return;
    void this.readMarks(this.selectionIntent, this.intent, this.credential, {
      version: 1,
      ...scope,
      objectId: this.selected,
    });
  }
  /**
   * Issue 267: opens one surface zone's moments (`POST /v1/runtime/flashback/marks` by `zoneId`),
   * so a region-hosted zone's why is reachable from the text path; `undefined` closes them. A
   * superseded zone or world discards a late answer.
   */
  openZoneMarks(zoneId: string | undefined): void {
    const intent = ++this.zoneMarksIntent;
    this.zoneMarksObserver?.destroy();
    this.zoneMarksObserver = undefined;
    void this.queries.cancelQueries({ queryKey: this.zoneMarksKey, exact: true });
    this.queries.removeQueries({ queryKey: this.zoneMarksKey, exact: true });
    const { scope } = this.getSnapshot();
    const credential = this.credential;
    const open = zoneId !== undefined && credential !== undefined && scope !== undefined;
    this.zoneMarksKey = [
      "living-scene",
      "zone-marks",
      this.intent,
      scope,
      intent,
      open ? zoneId : undefined,
    ];
    if (zoneId !== undefined && credential !== undefined && scope !== undefined) {
      const key = this.zoneMarksKey;
      const request: FlashbackMarksRequest = { version: 1, ...scope, zoneId };
      const observation = this.intent;
      this.zoneMarksObserver = new QueryObserver<FlashbackMarks>(this.queries, {
        queryKey: key,
        queryFn: skipToken,
      });
      this.zoneMarksObserver.subscribe(() => this.notify());
      void this.queries
        .fetchQuery({
          queryKey: key,
          staleTime: 0,
          queryFn: async ({ signal }) => {
            const value = await this.readObservation(
              "/v1/runtime/flashback/marks",
              credential,
              request,
              signal,
              decodeFlashbackMarks,
            );
            if (!("zoneId" in value.target) || value.target.zoneId !== zoneId)
              throw new ApiRefusal(403);
            return value;
          },
        })
        .catch((error: unknown) => {
          if (intent !== this.zoneMarksIntent || observation !== this.intent) return;
          this.refuseAuthorization(error);
        });
    }
    this.notify();
  }
  private async readMarks(
    selectionIntent: number,
    intent: number,
    credential: string,
    request: FlashbackMarksRequest & { readonly objectId: ObjectId },
  ): Promise<void> {
    try {
      await this.queries.fetchQuery({
        queryKey: this.marksKey,
        staleTime: 0,
        queryFn: async ({ signal }) => {
          const value = await this.readObservation(
            "/v1/runtime/flashback/marks",
            credential,
            request,
            signal,
            decodeFlashbackMarks,
          );
          if (!("objectId" in value.target) || value.target.objectId !== request.objectId)
            throw new ApiRefusal(403);
          return value;
        },
      });
    } catch (error) {
      if (selectionIntent !== this.selectionIntent || intent !== this.intent) return;
      this.refuseAuthorization(error);
    }
  }
  private async readSelection(
    selectionIntent: number,
    intent: number,
    credential: string,
    request: EntitySelectionRequest,
  ): Promise<void> {
    try {
      await this.queries.fetchQuery({
        queryKey: this.selectionKey,
        staleTime: 0,
        queryFn: async ({ signal }) => {
          const value = await this.readObservation(
            "/v1/runtime/entity",
            credential,
            request,
            signal,
            decodeEntitySelection,
          );
          if (value.objectId !== request.objectId) throw new ApiRefusal(403);
          return value;
        },
      });
    } catch (error) {
      if (selectionIntent !== this.selectionIntent || intent !== this.intent) return;
      this.refuseAuthorization(error);
    }
  }
  private dispatch(event: SceneStateProjectionEvent): void {
    const state = this.getSnapshot();
    const next = reduceSceneState(state, event);
    if (next === state) return;
    // Subscribers see projection invalidation together with dependent read retirement.
    this.publishing = true;
    try {
      if (
        this.selected &&
        !next.scene?.entities.some((entity) => entity.objectId === this.selected)
      ) {
        this.select(undefined);
        this.resetView();
      }
      this.queries.setQueryData(sceneProjectionKey, next);
    } finally {
      this.publishing = false;
    }
    this.notify();
    const following = this.following;
    if (
      following?.intent === this.intent &&
      next.scene?.entities.some((entity) => entity.objectId === following.objectId)
    ) {
      this.following = undefined;
      this.reselectView(following.objectId);
    }
  }
  private statusTimer: ReturnType<typeof setInterval> | undefined;
  replace(credential: string | undefined, scope: BrowserScope | undefined, denied = false): void {
    const intent = ++this.intent;
    this.following = undefined;
    this.credential = credential;
    this.traceView(false);
    this.flashback(undefined);
    this.select(undefined);
    this.openZoneMarks(undefined);
    const observation = this.observation;
    this.observation = undefined;
    if (observation) this.retirement = observation.disconnect();
    this.resetView();
    this.resetViewed();
    this.dispatch({ type: "replace", intent, scope: credential ? scope : undefined, denied });
    // A world mode writes no revision: while observing, the shown status is read again on a timer.
    clearInterval(this.statusTimer);
    this.statusTimer =
      credential && scope
        ? setInterval(() => this.refreshWorldStatus(), WORLD_STATUS_REFRESH_MS)
        : undefined;
    if (credential && scope) void this.observe(intent, credential, scope);
  }
  private async observe(intent: number, credential: string, scope: BrowserScope): Promise<void> {
    try {
      await this.retirement;
      if (intent !== this.intent) return;
      clientMeasurements.setWorld({ worldId: scope.worldId });
      const observation = new SceneProjectionClient(
        scope,
        () => this.openScene(scope, credential),
        (status, scene, projection) => {
          if (intent !== this.intent) return;
          if (status === "authorization_lost") this.revoke();
          else if (status === "ready" && scene)
            this.dispatch({ type: "snapshot", intent, scene, projection });
          else if (status === "recovering")
            this.dispatch({ type: "recovering", intent, scene, projection });
          else {
            this.select(undefined);
            this.resetView();
            this.resetViewed();
            this.dispatch(
              status === "connecting"
                ? { type: "connecting", intent }
                : status === "ready" || status === "unavailable"
                  ? { type: "failure", intent }
                  : { type: "incompatible", intent, code: status },
            );
          }
        },
        // The stream's points are recorded as the web client's own measurements.
        { measure: (name, category, value) => measure(name, category, value) },
      );
      this.observation = observation;
      await observation.connect();
    } catch {
      if (intent !== this.intent) return;
      this.select(undefined);
      this.resetView();
      this.resetViewed();
      this.dispatch({ type: "failure", intent });
    }
  }
}
