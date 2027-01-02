import { AsyncLocalStorage } from "node:async_hooks";
import type { TimelineClockPolicy, VerifiedToken } from "@clockgrove/application";
import type { CallerTarget, CheckedCaller, VisitorQuestion } from "@clockgrove/persistence";
import { retainWork } from "./database-work.js";
import { observePlay } from "./engine-telemetry.js";
import { withGuestCitations } from "./guest-citations.js";
import { playWorld, withPlayMetrics } from "./play-metrics.js";
import type { RuntimeScope } from "./types.js";

function once<T>(keep: (value: T) => boolean = (value) => value !== undefined) {
  const answers = new Map<string, Promise<T>>();
  const lookup = (key: readonly unknown[], read: () => Promise<T>) => {
    const id = JSON.stringify(key);
    const pending = answers.get(id);
    if (pending) return pending;
    const answer = read();
    answers.set(id, answer);
    // A join can establish a missing identity or membership during this very exchange.
    void answer.then(
      (value) => {
        if (!keep(value)) answers.delete(id);
      },
      () => answers.delete(id),
    );
    return answer;
  };
  return Object.assign(lookup, {
    forget: () => answers.clear(),
    snapshot: () =>
      Promise.all([...answers].map(async ([key, value]) => [key, await value] as const)),
    seed(entries: readonly (readonly [string, T])[]) {
      for (const [key, value] of entries) answers.set(key, Promise.resolve(value));
    },
  });
}

export const APP_TURN = "/v1/runtime/play";

// Admission precedes SDK dispatch. Hold only reader results, never an authorized
// context: each inner route must still check its own grant and construct its own metadata.
export const historyClient = new AsyncLocalStorage<
  import("@clockgrove/persistence").PostgreSqlClient
>();
class PlayChecks {
  historyRead?: <T>(project: () => Promise<T>) => Promise<T>;
  returning?: boolean;
  returned?: { away: unknown };
  app?: { token: string; act: boolean; member: boolean };
  request?: Request;
  prefix?: Uint8Array;
  placeTurn?: boolean;
  visiting?: "act" | "read";
  act?: { token: string; action?: Record<string, unknown> };
  history?: { id: string; summary: Record<string, unknown> };
  recorded?: string;
  answered?: ReturnType<typeof Promise.withResolvers<void>>;
  townClock?: TimelineClockPolicy;
  recoverClock?: () => Promise<void>;
  created = false;
  joined = false;
  joinAnswered: Promise<void> | undefined;
  joinGames?: Record<string, unknown>;
  town?: RuntimeScope;
  entering?: "start" | "join";
  entry?: { issuer: string; subject: string; target: CallerTarget; townBirth?: unknown };
  guestBytes?: number;
  door?: CheckedCaller;
  commandId?: string;
  /** A paid choice can travel with the command it selects, within this admission only. */
  settlement?: {
    commandId: string;
    values: readonly unknown[];
    committed(): void;
    finish(): Promise<import("@clockgrove/contracts").WorldModeState>;
  };
  picked?: { commandId: string; revision?: bigint };
  /** The first talk attempt can still use admission for its answer. */
  answerFor?: string;
  used = false;
  install(caller: CheckedCaller) {
    this.door = caller;
    playWorld(caller.scope?.worldId);
    const { scope, play } = caller;
    if (scope && this.entry) {
      const { issuer, subject } = this.entry;
      this.caller.seed([
        [
          JSON.stringify([
            issuer,
            subject,
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.spaceId,
          ]),
          caller,
        ],
      ]);
    }
    if (scope && play?.home) {
      this.commandId = play.commandId;
      this.played.seed([
        [JSON.stringify([scope.tenantId, scope.worldId, play.player]), play.played],
      ]);
    }
  }
  readonly token = once<VerifiedToken>();
  readonly guest = once<Response>();
  readonly caller = once<CheckedCaller | undefined>(
    (caller) => caller?.stands === true || !!caller?.play,
  );
  readonly played = once<boolean>();
}

export const visitorQuestion = new AsyncLocalStorage<VisitorQuestion>();
const exchange = new AsyncLocalStorage<{ checks?: PlayChecks }>();
export type PlayHints = Array<() => Promise<unknown>>;
export const turnHints = new AsyncLocalStorage<{
  pending?: PlayHints;
  flush: () => Promise<void>;
}>();

export function deferPlayHint(send: () => Promise<unknown>): boolean {
  const hints = turnHints.getStore()?.pending;
  if (!hints) return false;
  hints.push(send);
  return true;
}

const inner = new AsyncLocalStorage<true>();

/** Only shared play enters this context. Neither a header nor a serialized request carries it. */
export function playRoute<T>(work: () => Promise<T>) {
  return admissionChecks() ? inner.run(true, work) : work();
}

export const admissionChecks = () => exchange.getStore()?.checks;
export const playChecks = () => (inner.getStore() ? admissionChecks() : undefined);

/** Only the room asked about and its owning place can use this preparation. */
export function playDestination(scope: RuntimeScope, principalId: string) {
  const caller = playChecks()?.door;
  const asked = caller?.scope;
  if (
    asked &&
    (caller.principalId === principalId || caller.play?.player === principalId) &&
    scope.tenantId === asked.tenantId &&
    scope.worldId === asked.worldId &&
    scope.timelineId === asked.timelineId &&
    (scope.spaceId === asked.spaceId || scope.spaceId === caller.play?.home)
  )
    return caller.play;
  return undefined;
}

/** The guest issuer and the tool ask the same GET for the token's destination and standing. */
export async function guestLookup(token: string, read: () => Promise<Response>): Promise<Response> {
  const checks = admissionChecks();
  return checks ? (await checks.guest([token], read)).clone() : read();
}

export function withPlayCalls<
  E extends { readonly RUNTIME_SIGNING_SECRET?: string; HYPERDRIVE?: { connectionString: string } },
>(
  withPlayConnection: (
    connection: string,
    serve: () => Promise<Response>,
    active: (() => boolean) | "media",
  ) => Promise<Response>,
) {
  return function wrapPlayRequest<T extends E>(
    fetch: (request: Request, env: T) => Promise<Response>,
  ) {
    const serve = withGuestCitations(fetch);
    return (request: Request, env: T): Promise<Response> => {
      if (request.method === "POST" && new URL(request.url).pathname === "/v1/runtime/media/send")
        return withPlayConnection(
          env.HYPERDRIVE?.connectionString ?? "",
          () => serve(request, env),
          "media",
        );
      if (
        request.method !== "POST" ||
        !["/mcp", APP_TURN].includes(new URL(request.url).pathname) ||
        exchange.getStore()
      )
        return serve(request, env);
      const call: { checks?: PlayChecks } = { checks: new PlayChecks() };
      return exchange.run(call, async () => {
        try {
          const response = await withPlayMetrics(
            () =>
              withPlayConnection(
                env.HYPERDRIVE?.connectionString ?? "",
                () => serve(request, env),
                () => !!call.checks?.entering,
              ),
            observePlay,
          );
          const gate = call.checks?.answered;
          if (!response.body || !gate) return response;
          // Start independent work only after the response body is handed off, including
          // when a disconnected client cancels the stream before reading the answer.
          const pipe = new TransformStream<Uint8Array, Uint8Array>();
          // The HTTP transport has no client acknowledgement. Give its final chunk
          // a turn to flush before background sockets compete for the same host.
          // Decision: 25 ms off the answer path (local MCP delivery took 4–9 ms).
          const release = () => setTimeout(gate.resolve, 25);
          void retainWork(response.body.pipeTo(pipe.writable)).then(release, release);
          delete call.checks?.answered;
          return new Response(pipe.readable, response);
        } finally {
          call.checks?.answered?.resolve();
          // Background tasks can outlive the response. Drop all credentials and reader results.
          delete call.checks;
        }
      });
    };
  };
}

// Only resolved reader values cross the internal RPC. Each operation still checks its own
// grant, including on a replay. Never carry promises, HTTP responses or a live cache.
export async function playAdmission() {
  const checks = admissionChecks();
  if (!checks) throw new Error("Missing play exchange");
  return {
    ...(checks.townClock && { townClock: checks.townClock }),
    token: await checks.token.snapshot(),
    caller: (await checks.caller.snapshot()).filter(
      ([, caller]) => !checks.entry || caller === checks.door,
    ),
  };
}

export async function withPlayAdmission<T>(
  values: Awaited<ReturnType<typeof playAdmission>>,
  work: () => Promise<T>,
) {
  const checks = new PlayChecks();
  if (values.townClock) checks.townClock = values.townClock;
  checks.token.seed(values.token);
  checks.caller.seed(values.caller);
  for (const [, caller] of values.caller) if (caller?.play) checks.install(caller);
  const call: { checks?: PlayChecks } = { checks };
  try {
    return await exchange.run(call, () =>
      playRoute(async () => {
        try {
          return await work();
        } finally {
          // A refusal before submission or a failed batch still owes the provider its charge.
          await checks.settlement?.finish();
        }
      }),
    );
  } finally {
    delete call.checks;
  }
}
