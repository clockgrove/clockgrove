import {
  type BrowserScope,
  ContractDecodeError,
  decodeObserverSceneMessage,
  decodeSceneServerControl,
  encodeSceneConnectionControl,
  type LivingScene,
  SCENE_PROJECTION_VERSION,
  SCENE_PROTOCOL,
  SCENE_PROTOCOL_VERSION,
  type SceneCompatibilityCode,
  SceneCompatibilityError,
  type ScenePerception,
  type ScenePerceptionGap,
  type ScenePresence,
  type SceneProjection,
  type SceneSpaceDescription,
  type SceneTransientCue,
  type SceneWhoIsHereResult,
} from "@clockgrove/contracts/client";
import {
  initialConvergence,
  type ProjectionReduction,
  type RecoveryBudget,
  reduceProjection,
} from "./convergence.js";
import { livingSceneOf, sameSceneScope } from "./scene-patch.js";
import { type ClientTelemetry, record, timed } from "./telemetry.js";
import { ApiRefusal } from "./world-client.js";

export interface ProjectionSocket {
  readonly closed?: Promise<void>;
  readonly protocol?: string;
  /**
   * The `performance.now()` reading at which to replace this socket with one opened with a fresh
   * token, before the server closes it for its token's expired authentication. Absent, never.
   */
  readonly renewAt?: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(): void;
}
export type SceneStreamStatus =
  | "connecting"
  | "ready"
  | "recovering"
  | "unavailable"
  | "authorization_lost"
  // A final incompatibility: the projection is discarded and the client retired.
  | SceneCompatibilityCode;

/**
 * Reconnection after a retryable loss: a close, pressure, a lost server ledger or a rejoin.
 * Decisions: the first delay is the runtime's 1 s retry hint (`SPACE_MAILBOX_BOUNDS.retryAfterSeconds`),
 * doubling over five attempts to 16 s, about 31 s in all, past the owner mailbox's 30 s request
 * deadline. Each delay is cut by up to half at random so a reconnect storm spreads out. A gap this
 * client detected uses reducer-directed resume recovery. An applied
 * projection resets the count; the sixth loss in a row is `unavailable`.
 */
export const SCENE_RECONNECT = { firstDelayMs: 1_000, attempts: 5 } as const;

// Runtime delivery permits four outstanding frames and at most 64 recovery revisions.
// Decision: wait one first-reconnect interval for reordered predecessors before requesting repair.
// Decision: an outstanding backfill or snapshot request lives 30 s without progress, the runtime
// owner mailbox's request deadline (`SPACE_MAILBOX_BOUNDS.requestDeadlineMs`), within which an
// admitted resume is answered or refused. Then a backfill escalates to a snapshot request, and a
// snapshot request to a `SCENE_RECONNECT` reconnect.
export const SCENE_RECOVERY: RecoveryBudget = {
  maxBufferedPatches: 4,
  maxRevisionGap: 64n,
  gapTimeoutMs: SCENE_RECONNECT.firstDelayMs,
  requestTimeoutMs: 30_000,
};

/**
 * The longest wait between reconnects to a server older than this client, as during a deployment
 * swap. Decision: the last step of `SCENE_RECONNECT` (16 s), so the wait has no attempt cap, only
 * a delay cap: the swap ends when the deployment does, which this client cannot know, and a person
 * never faces a final screen without a control. A newer server is final at once: only a refreshed
 * client can match it. Each retry is a fresh connection, so rejected snapshots never count toward
 * the runtime's unacknowledged frames (`SCENE_DELIVERY_BOUNDS.unacknowledged`).
 */
/**
 * How long a created socket may take to open. Decision: the runtime owner mailbox's request deadline
 * (`SPACE_MAILBOX_BOUNDS.requestDeadlineMs`), the same lifetime as an outstanding request, so a hung
 * connect is bounded like a hung resume. A socket not open by then is closed and counts as a loss:
 * a `SCENE_RECONNECT` reconnect.
 */
export const SCENE_OPEN_TIMEOUT_MS = SCENE_RECOVERY.requestTimeoutMs;

export const SCENE_OLDER_SERVER_MAX_DELAY_MS = SCENE_RECONNECT.firstDelayMs * 2 ** 4;

/** One current transport, with a retained successfully applied recovery cursor. */
export class SceneProjectionClient {
  private socket: ProjectionSocket | undefined;
  private resumed = false;
  private lastPerceptionCursor: string | undefined;
  private convergence;
  private gapTimer: ReturnType<typeof setTimeout> | undefined;
  private reducedAt = 0;
  private generation = 0;
  private retiring: Promise<void> = Promise.resolve();
  private attempts = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private openTimer: ReturnType<typeof setTimeout> | undefined;
  private renewTimer: ReturnType<typeof setTimeout> | undefined;
  // Aborts the current connect's ticket exchange on a disconnect, a newer connect or the open timeout.
  private opening: AbortController | undefined;
  // Each shown cue's dedupe key and when it stops counting, on the `performance.now()` clock.
  private cueKeys = new Map<string, number>();
  // The server is older than this client: reconnecting without an attempt cap until it matches.
  private olderServer = false;
  constructor(
    private readonly scope: BrowserScope,
    // A promise is a ticket exchange; a 401 or 403 `ApiRefusal` from it is `authorization_lost`.
    // The signal aborts when this connect is retired or times out (`SCENE_OPEN_TIMEOUT_MS`).
    private readonly open: (signal: AbortSignal) => ProjectionSocket | Promise<ProjectionSocket>,
    private readonly changed: (
      status: SceneStreamStatus,
      scene: LivingScene | undefined,
      projection?: SceneProjection,
    ) => void,
    // Absent, nothing is recorded.
    private readonly telemetry?: ClientTelemetry,
    // Each transient cue to show: at most one per dedupe key while that key counts.
    private readonly cue?: (cue: SceneTransientCue) => void,
    /** Synchronous delivery. Returning normally accepts the record for acknowledgement. */
    private readonly observe?: (
      record: ScenePerception | ScenePerceptionGap | SceneSpaceDescription,
    ) => void,
    private readonly presence?: (record: SceneWhoIsHereResult | ScenePresence) => void,
  ) {
    this.convergence = initialConvergence(scope);
  }
  /** Requests the current anchor description. Returns false while the socket is unavailable. */
  describeSpace(): boolean {
    return this.requestRead("describe_space");
  }
  /** Requests the visible roster and subscribes this socket to live visitor changes. */
  whoIsHere(): boolean {
    return this.requestRead("who_is_here");
  }
  private requestRead(type: "describe_space" | "who_is_here"): boolean {
    if (!this.resumed || !this.socket) return false;
    try {
      this.socket.send(
        encodeSceneConnectionControl({
          protocolVersion: SCENE_PROTOCOL_VERSION,
          type,
        }),
      );
      return true;
    } catch {
      return false;
    }
  }
  connect(): Promise<void> {
    return this.start(false);
  }
  /**
   * Opens the next socket. A renewal keeps the committed scene shown: it reports no `connecting`,
   * and the new socket resumes from the last applied revision.
   */
  private async start(renewal: boolean): Promise<void> {
    const retirement = this.retire();
    const generation = this.generation;
    await retirement;
    if (generation !== this.generation) return;
    if (!renewal) this.changed("connecting", undefined);
    if (generation !== this.generation) return;
    const controller = new AbortController();
    this.opening = controller;
    // The open timeout covers the ticket exchange too, so a stalled exchange is a loss like a socket
    // that does not open.
    this.openTimer = setTimeout(() => {
      if (generation === this.generation) this.recover();
    }, SCENE_OPEN_TIMEOUT_MS);
    let opening: ProjectionSocket | Promise<ProjectionSocket>;
    try {
      opening = this.open(controller.signal);
    } catch {
      record(this.telemetry, "client_errors", "socket");
      if (generation === this.generation) this.fail("unavailable");
      return;
    }
    let socket: ProjectionSocket;
    try {
      // A synchronous socket is attached in this turn, as before; only an exchange is awaited.
      socket = "then" in opening ? await opening : opening;
    } catch (error) {
      if (generation !== this.generation) return;
      record(this.telemetry, "client_errors", "socket");
      if (error instanceof ApiRefusal && (error.status === 401 || error.status === 403))
        this.fail("authorization_lost");
      else this.recover();
      return;
    }
    // A disconnect or a newer connect during the exchange wins; the late socket is closed.
    if (generation !== this.generation) {
      try {
        socket.close();
      } catch {}
      return;
    }
    this.socket = socket;
    this.opening = undefined;
    this.convergence = timed(
      this.telemetry,
      "reducer_latency_ms",
      "control",
      () =>
        reduceProjection(this.convergence, {
          type: "reconnect",
          scope: this.scope,
          audienceHash: this.convergence.audienceHash,
          elapsedMs: 0,
          budget: SCENE_RECOVERY,
        }).state,
    );
    this.reducedAt = performance.now();
    let delivered = false;
    let awaitingDelivery = true;
    let reachedReady = renewal && this.convergence.projection !== null;
    let notifiedStatus: SceneStreamStatus | undefined;
    let connectionVersion = 0;
    let endpoints: bigint[] = [];
    let acknowledged: bigint | null = null;
    // When the resume that opened this delivery wait was sent.
    let resumedAt: number | undefined;
    const resume = (revision: bigint | null) => {
      endpoints = [];
      acknowledged = null;
      connectionVersion++;
      socket.send(
        encodeSceneConnectionControl({
          protocolVersion: SCENE_PROTOCOL_VERSION,
          type: "resume",
          lastAppliedRevision: revision,
          ...(connectionVersion === 1 && this.lastPerceptionCursor !== undefined
            ? { lastPerceptionCursor: this.lastPerceptionCursor }
            : {}),
        }),
      );
    };
    // One timer: the outstanding request's lifetime, else the gap wait for buffered patches.
    const arm = () => {
      clearTimeout(this.gapTimer);
      const { outstanding, pending, requestElapsedMs, gapElapsedMs } = this.convergence;
      if (!outstanding && !pending.length) {
        // A resume of a retained projection is no reducer request, but has the same lifetime.
        if (awaitingDelivery && resumedAt !== undefined)
          this.gapTimer = setTimeout(
            () => {
              if (generation === this.generation && awaitingDelivery) this.recover();
            },
            Math.max(0, SCENE_RECOVERY.requestTimeoutMs - (performance.now() - resumedAt)),
          );
        return;
      }
      this.gapTimer = setTimeout(
        () => {
          if (generation !== this.generation) return;
          try {
            const now = performance.now();
            const elapsedMs = now - this.reducedAt;
            this.reducedAt = now;
            commit(
              timed(this.telemetry, "reducer_latency_ms", "control", () =>
                reduceProjection(this.convergence, {
                  type: "elapsed",
                  intent: this.convergence.intent,
                  elapsedMs,
                  budget: SCENE_RECOVERY,
                }),
              ),
            );
          } catch {
            if (generation === this.generation) this.fail("unavailable");
          }
        },
        Math.max(
          0,
          outstanding
            ? SCENE_RECOVERY.requestTimeoutMs - requestElapsedMs
            : SCENE_RECOVERY.gapTimeoutMs - gapElapsedMs,
        ),
      );
    };
    const commit = (reduction: ProjectionReduction, snapshotRevision?: bigint) => {
      const { projection: previous, audienceHash } = this.convergence;
      this.convergence = reduction.state;
      clearTimeout(this.gapTimer);
      const next = this.convergence.projection;
      // A patch can change the audience before its replacement snapshot arrives.
      const audienceChanged =
        audienceHash !== null && audienceHash !== this.convergence.audienceHash;
      if (audienceChanged) {
        acknowledged = null;
        this.lastPerceptionCursor = undefined;
      }
      // For direct replacements, report the discard before publishing the new scene.
      if (audienceChanged && previous && next) {
        this.changed(reachedReady ? "recovering" : "connecting", undefined);
        if (generation !== this.generation) return;
      }
      // Ignored snapshots, duplicate patches and elapsed actions cannot satisfy delivery.
      // A compatible snapshot at the retained revision does deliver that committed state.
      if (next && (next !== previous || snapshotRevision === next.revision))
        awaitingDelivery = false;
      const status =
        awaitingDelivery || !next || this.convergence.pending.length || this.convergence.outstanding
          ? reachedReady
            ? "recovering"
            : "connecting"
          : "ready";
      if (status === "ready") reachedReady = true;
      const publishProjection = next && (next !== previous || (!delivered && !awaitingDelivery));
      if (publishProjection) {
        delivered = true;
        this.attempts = 0;
        this.olderServer = false;
      }
      if (publishProjection || status === "recovering" || status !== notifiedStatus) {
        notifiedStatus = status;
        this.changed(status, next ? livingSceneOf(next) : undefined, next ?? undefined);
        if (generation !== this.generation) return;
      }
      if (next && acknowledged !== next.revision && endpoints.includes(next.revision)) {
        socket.send(
          encodeSceneConnectionControl({
            protocolVersion: SCENE_PROTOCOL_VERSION,
            type: "ack",
            revision: next.revision,
            connectionVersion,
          }),
        );
        acknowledged = next.revision;
        endpoints = endpoints.filter((revision) => revision > next.revision);
      }
      if (generation !== this.generation) return;
      for (const request of reduction.requests) {
        if (request.type === "reconnect") {
          this.recover();
          return;
        }
        record(
          this.telemetry,
          "scene_recovery",
          request.type === "backfill" ? "gap" : "snapshot_fallback",
        );
        delivered = false;
        resume(request.type === "backfill" ? request.fromRevision : null);
      }
      arm();
    };
    // A mismatched scene never stays live: the committed projection is discarded first.
    const incompatible = (code: SceneCompatibilityCode, actual: unknown) => {
      const lowest =
        code === "unsupported_protocol_version"
          ? SCENE_PROTOCOL_VERSION
          : code === "unsupported_projection_version"
            ? SCENE_PROJECTION_VERSION
            : undefined;
      if (lowest === undefined || typeof actual !== "number" || actual >= lowest) {
        this.fail(code);
        return;
      }
      this.lastPerceptionCursor = undefined;
      this.olderServer = true;
      this.convergence = initialConvergence(this.scope);
      this.recover();
    };
    socket.onopen = () => {
      if (generation !== this.generation) return;
      clearTimeout(this.openTimer);
      try {
        if (socket.protocol !== undefined && socket.protocol !== SCENE_PROTOCOL) {
          this.lastPerceptionCursor = undefined;
          this.fail("unavailable");
          return;
        }
        resume(
          this.convergence.outstanding?.type === "snapshot"
            ? null
            : (this.convergence.projection?.revision ?? null),
        );
        if (generation !== this.generation) return;
        this.resumed = true;
        resumedAt = performance.now();
        // A token already within the margin is not renewed ahead (a provider handing out such tokens
        // would renew on every open); the server's `authentication_expired` reconnects it instead.
        if (socket.renewAt !== undefined && socket.renewAt > resumedAt)
          this.renewTimer = setTimeout(() => {
            if (generation === this.generation) this.renew();
          }, socket.renewAt - resumedAt);
        arm();
      } catch {
        if (generation === this.generation) this.fail("unavailable");
      }
    };
    socket.onmessage = ({ data }) => {
      if (generation !== this.generation) return;
      try {
        const value: unknown = JSON.parse(data);
        if (
          typeof value === "object" &&
          value !== null &&
          "type" in value &&
          (value.type === "recovery" ||
            value.type === "disconnect" ||
            value.type === "perception" ||
            value.type === "perception_gap" ||
            value.type === "presence" ||
            value.type === "who_is_here_result" ||
            value.type === "space_description")
        ) {
          const control = decodeSceneServerControl(value);
          if (
            control.type === "perception" ||
            control.type === "perception_gap" ||
            control.type === "presence" ||
            control.type === "who_is_here_result" ||
            control.type === "space_description"
          ) {
            const cursor = control.type === "perception" ? control.cursor : undefined;
            try {
              if (control.type === "presence" || control.type === "who_is_here_result")
                this.presence?.(control);
              else this.observe?.(control);
            } catch {
              // A listener's own decoding errors say nothing about this socket's compatibility.
              if (generation === this.generation) this.fail("unavailable");
              return;
            }
            if (cursor === undefined || generation !== this.generation) return;
            socket.send(
              encodeSceneConnectionControl({
                protocolVersion: SCENE_PROTOCOL_VERSION,
                type: "perception_ack",
                cursor,
              }),
            );
            if (generation === this.generation) this.lastPerceptionCursor = cursor;
            return;
          }
          if (control.type === "disconnect" && control.reason === "unauthorized") {
            this.fail("authorization_lost");
          } else if (control.type === "disconnect" && control.reason === "authentication_expired") {
            this.renew();
          } else if (control.type === "disconnect" && control.reason !== "stale_authority_epoch") {
            if (control.reason === "unsupported_protocol") this.lastPerceptionCursor = undefined;
            this.fail("unavailable");
          } else if (control.reason !== "snapshot_required") {
            // Pressure, a lost server ledger or a rejoin: only a fresh connection restarts at
            // connection version 1 under the current authority epoch.
            this.recover();
          } else {
            delivered = false;
            awaitingDelivery = true;
            const current = this.convergence.projection;
            this.changed(
              reachedReady ? "recovering" : "connecting",
              current ? livingSceneOf(current) : undefined,
              current ?? undefined,
            );
          }
          return;
        }
        const now = performance.now();
        const elapsedMs = now - this.reducedAt;
        // A projection snapshot or patch is timed as itself; every other frame (a cue, recovery,
        // connections or disconnect) is a control frame and never counted as a patch.
        const frame =
          typeof value === "object" && value !== null && "type" in value ? value.type : undefined;
        const reduction = timed(
          this.telemetry,
          "reducer_latency_ms",
          frame === "snapshot" || frame === "patch" ? frame : "control",
          () =>
            reduceProjection(this.convergence, {
              type: "message",
              message: value,
              intent: this.convergence.intent,
              elapsedMs,
              budget: SCENE_RECOVERY,
            }),
        );
        if (!sameSceneScope(this.scope, reduction.state.scope))
          throw new ContractDecodeError("message", "scope mismatch");
        const decoded = frame === "cue" ? decodeObserverSceneMessage(value) : undefined;
        if (decoded?.lane === "transient") {
          this.show(
            decoded.payload,
            Date.parse(decoded.payload.expiresAt) - Date.parse(decoded.sentAt),
          );
          return;
        }
        // The reducer has strictly validated the whole message. Only read envelope metadata
        // here; decoding again would traverse every snapshot collection or patch operation.
        if (
          typeof value !== "object" ||
          value === null ||
          !("lane" in value) ||
          value.lane !== "projection" ||
          !("projectionRevision" in value) ||
          typeof value.projectionRevision !== "string"
        )
          return;
        const revision = BigInt(value.projectionRevision);
        endpoints = [...endpoints, revision].slice(-SCENE_RECOVERY.maxBufferedPatches);
        this.reducedAt = now;
        commit(reduction, "type" in value && value.type === "snapshot" ? revision : undefined);
      } catch (error) {
        if (generation !== this.generation) return;
        // Only the compatibility code leaves; other decoder diagnostics stay at their boundary.
        if (error instanceof SceneCompatibilityError) incompatible(error.code, error.actual);
        else this.fail("unavailable");
      }
    };
    socket.onclose = () => {
      if (generation === this.generation) this.recover();
    };
    socket.onerror = () => {
      record(this.telemetry, "client_errors", "socket");
      if (generation === this.generation) this.recover();
    };
  }
  /** Shows a cue unless one with its key was shown within that cue's lifetime. */
  private show(cue: SceneTransientCue, lifetimeMs: number): void {
    const now = performance.now();
    for (const [key, until] of this.cueKeys) if (until <= now) this.cueKeys.delete(key);
    if (this.cueKeys.has(cue.dedupeKey)) return;
    this.cueKeys.set(cue.dedupeKey, now + lifetimeMs);
    this.cue?.(cue);
  }
  /** Reconnects with jittered exponential backoff (`SCENE_RECONNECT`; uncapped while the server is older), keeping the applied cursor. */
  private recover(): void {
    if (!this.olderServer && this.attempts >= SCENE_RECONNECT.attempts) {
      this.fail("unavailable");
      return;
    }
    record(this.telemetry, "scene_recovery", "reconnect");
    const delay =
      Math.min(SCENE_RECONNECT.firstDelayMs * 2 ** this.attempts, SCENE_OLDER_SERVER_MAX_DELAY_MS) *
      (1 - Math.random() / 2);
    this.attempts += 1;
    void this.retire();
    const generation = this.generation;
    const current = this.convergence.projection;
    this.changed("recovering", current ? livingSceneOf(current) : undefined, current ?? undefined);
    this.retry = setTimeout(() => {
      if (generation !== this.generation) return;
      const reconnect = this.connect();
      const connecting = this.generation;
      void reconnect.catch(() => {
        if (connecting === this.generation) this.fail("unavailable");
      });
    }, delay);
  }
  /** Replaces the socket at once with one opened with a fresh token, with no backoff and no attempt. */
  private renew(): void {
    const renewing = this.start(true);
    const generation = this.generation;
    void renewing.catch(() => {
      if (generation === this.generation) this.fail("unavailable");
    });
  }
  private fail(status: "unavailable" | "authorization_lost" | SceneCompatibilityCode): void {
    void this.reset(status === "unavailable");
    this.changed(status, undefined);
  }
  disconnect(): Promise<void> {
    return this.reset(false);
  }
  private reset(keepPerceptionCursor: boolean): Promise<void> {
    this.convergence = initialConvergence(this.scope);
    this.attempts = 0;
    this.olderServer = false;
    if (!keepPerceptionCursor) this.lastPerceptionCursor = undefined;
    this.cueKeys.clear();
    return this.retire();
  }
  private retire(): Promise<void> {
    clearTimeout(this.retry);
    clearTimeout(this.gapTimer);
    clearTimeout(this.openTimer);
    clearTimeout(this.renewTimer);
    this.opening?.abort();
    this.opening = undefined;
    this.generation++;
    const generation = this.generation;
    const socket = this.socket;
    this.resumed = false;
    this.socket = undefined;
    if (socket) {
      // Detach callbacks before close, which may synchronously notify the old transport.
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close();
        this.retiring = Promise.resolve(socket.closed);
      } catch {
        this.retiring = Promise.reject();
      }
      this.retiring = this.retiring.catch(() => {
        if (generation !== this.generation) return;
        this.convergence = initialConvergence(this.scope);
        this.changed("unavailable", undefined);
      });
    }
    return this.retiring;
  }
}
