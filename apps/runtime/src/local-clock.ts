import {
  AuthenticationRefusedError,
  AuthorizationRefusedError,
  JournalRouteNotFoundError,
} from "@clockgrove/application";
import { ContractDecodeError } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { OwnerMailboxError } from "./mailbox.js";
import {
  authenticationRefusalBody,
  authenticationRefusalStatus,
  type RuntimeAuthenticationDependencies,
  TrustedRuntimeRequestAuthenticator,
} from "./trusted-composition.js";
import type { RuntimeScope } from "./types.js";
import { type ClockAdvanceTarget, WorldCatchingUpError } from "./world-commands.js";

/** Local-only wall and simulation clock controls. */
export const LOCAL_WALL_ADVANCE_ROUTE = "/v1/runtime/clock/advance-wall";
export const LOCAL_CLOCK_ADVANCE_ROUTE = "/v1/runtime/clock/advance";

/** The grant a clock control needs, as for the clock commands (issue 679). */
export const LOCAL_CLOCK_GRANT = "runtime:world-clock";

export interface LocalClockAdvance {
  readonly simulationTime: bigint;
  readonly revision: bigint;
  readonly commands: number;
  readonly complete: boolean;
}

export interface LocalClockPorts {
  readonly authentication: RuntimeAuthenticationDependencies;
  advance(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    target: ClockAdvanceTarget,
  ): Promise<LocalClockAdvance>;
}

export class InvalidClockAdvanceError extends Error {}

/** A positive safe integer of milliseconds, or undefined when absent; throws on anything else. */
function milliseconds(value: unknown): bigint | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new InvalidClockAdvanceError();
  return BigInt(value);
}

/**
 * Both controls accept a positive spanMs. Only a simulation advance can also target
 * its absolute simulation time `throughMs`, which a retry after a 503 can repeat safely, since an
 * entry that timed out may still have committed.
 */
export async function handleLocalClockAdvance(
  request: Request,
  ports:
    | LocalClockPorts
    | {
        readonly authentication: RuntimeAuthenticationDependencies;
        readonly worldId: string;
        advanceWall(spanMs: number): Promise<number>;
      },
): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  if (request.method !== "POST") return new Response(null, { status: 405, headers });
  try {
    const auth = new TrustedRuntimeRequestAuthenticator(ports.authentication);
    let fields: Record<string, unknown> = {};
    const identified = await auth.identifyWith(request, async () => {
      const body: unknown = await request.json().catch(() => undefined);
      if (typeof body !== "object" || body === null) throw new InvalidClockAdvanceError();
      fields = body as Record<string, unknown>;
      // The advance is no client command; its request ID is minted here.
      return { ...body, commandId: crypto.randomUUID() };
    });
    const spanMs = milliseconds(fields.spanMs);
    const throughMs = milliseconds(fields.throughMs);
    // Exactly one of the two.
    if ((spanMs === undefined) === (throughMs === undefined)) throw new InvalidClockAdvanceError();
    const context = await auth.authorize(identified, undefined, LOCAL_CLOCK_GRANT);
    if ("advanceWall" in ports) {
      if (spanMs === undefined) throw new InvalidClockAdvanceError();
      if (
        identified.principalId !== "principal-runtime" ||
        identified.scope.worldId !== ports.worldId
      )
        throw new AuthorizationRefusedError("local owner required");
      return Response.json({ nowMs: await ports.advanceWall(Number(spanMs)) }, { headers });
    }
    const advanced = await ports.advance(
      identified.scope,
      context,
      throughMs === undefined ? { spanMs: spanMs as bigint } : { throughMs },
    );
    return Response.json(
      {
        simulationTime: advanced.simulationTime.toString(),
        revision: advanced.revision.toString(),
        commands: advanced.commands,
        complete: advanced.complete,
      },
      { headers },
    );
  } catch (error) {
    if (error instanceof InvalidClockAdvanceError || error instanceof ContractDecodeError)
      return Response.json({ error: "invalid_clock_advance" }, { status: 400, headers });
    if (error instanceof AuthenticationRefusedError)
      return Response.json(authenticationRefusalBody(error), {
        status: authenticationRefusalStatus(error),
        headers,
      });
    if (error instanceof AuthorizationRefusedError)
      return Response.json({ error: "authorization_refused" }, { status: 403, headers });
    if (error instanceof JournalRouteNotFoundError)
      return Response.json({ error: "space_not_found" }, { status: 404, headers });
    if (error instanceof WorldCatchingUpError)
      return Response.json(
        { error: "world_catching_up" },
        { status: 503, headers: { ...headers, "retry-after": "1" } },
      );
    if (error instanceof OwnerMailboxError)
      return Response.json(
        { error: error.code, retryAfterSeconds: error.retryAfterSeconds },
        {
          status: 503,
          headers: { ...headers, "retry-after": String(error.retryAfterSeconds) },
        },
      );
    return Response.json({ error: "clock_advance_failed" }, { status: 500, headers });
  }
}
