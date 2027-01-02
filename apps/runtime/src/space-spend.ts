import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { decodeOpaqueId, type SpaceUsageAdmissionSource } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import type { ModelGateway } from "@clockgrove/model-gateway";
import { authorizedRead, freshTraceId, withClientTransaction } from "@clockgrove/persistence";
import { NO_CALL, type TalkUsage, talkUsage } from "./cost-totals.js";
import { appendFeatureCall, type FeatureConnection, recordModelCost } from "./model-accounting.js";
import { type AdmissionAnswer, admitSpaceSpend, spaceAdmission } from "./usage-admission.js";
import type { UsageSigningSecret } from "./usage-webhooks.js";

/** Whose budgets a call outside any turn spends, and on which connection it is held and settled. */
export interface SpaceCaller {
  readonly connect: FeatureConnection;
  readonly scope: Parameters<typeof appendFeatureCall>[1];
  readonly source: SpaceUsageAdmissionSource;
  readonly usageSecret: UsageSigningSecret | undefined;
  /** The player who asked; the world itself when absent, which no player's budget holds. */
  readonly authorization?: RuntimeAuthorizationContext;
  /** How many provider calls one job may make; one call when absent. */
  readonly calls?: JobCalls;
}

/** A job of several calls: fewer than `least` can't finish it, and it never needs more than `most`. */
export interface JobCalls {
  readonly least: number;
  readonly most: number;
}

/** The calls of `JobCalls` that try a picture's reader on a board: one, and another if it fails. */
export const BOARD_CALLS: JobCalls = { least: 1, most: 2 };

export type Usage = TalkUsage;
/** What a call that may have reached its provider without a receipt settles at. */
export const UNKNOWN_CALL: Usage = { calls: 1, inputTokens: null, outputTokens: null };

/** The space's mode, a budget or its hook refused the call, so no provider was asked. */
export class UsageRefused extends Error {
  constructor(override readonly cause: string) {
    super(`usage refused: ${cause}`);
  }
}

/**
 * Holds one call, or a job's several: mode and budgets in their own transaction, then the hook with
 * no lock held. An admitted answer's `calls` is the most the job may make, and its `settle` records
 * what it spent (`docs/protocols/usage.md`).
 */
export async function holdSpaceCall(caller: SpaceCaller): Promise<AdmissionAnswer> {
  const { connect, source } = caller;
  const { tenantId, worldId, timelineId, spaceId } = caller.scope;
  const call = crypto.randomUUID();
  const authorization = caller.authorization ?? {
    tenantId: decodeOpaqueId(tenantId, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1 as const, allowedCategories: ["operator_evidence" as const] },
  };
  if (authorization.tenantId !== tenantId)
    return { admitted: false, cause: "usage_admission_unavailable" };
  const settle = (usage: Usage, costMicrousd: number | null = null) =>
    recordModelCost(source, call, "settlement", costMicrousd, usage, () =>
      connect((client) =>
        withClientTransaction(client, { authorization }, async () => {
          await client.query("SELECT clockgrove.settle_space_usage($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
            tenantId,
            worldId,
            timelineId,
            spaceId,
            source,
            call,
            usage.calls,
            usage.inputTokens,
            usage.outputTokens,
          ]);
        }),
      ),
    );
  let row: Record<string, unknown> | undefined;
  try {
    await connect(async (client) => {
      const answered = await authorizedRead(
        client,
        authorization,
        "SELECT * FROM clockgrove.admit_space_usage(caller.tenant,$1,$2,$3,$4,$5,$6,$7)",
        [
          worldId,
          timelineId,
          spaceId,
          source,
          call,
          caller.calls?.least ?? 1,
          caller.calls?.most ?? 1,
        ],
      );
      row = answered.rows[0] as Record<string, unknown>;
    });
  } catch {
    row = undefined;
  }
  if (row === undefined) return { admitted: false, cause: "usage_admission_unavailable" };
  const grant = spaceAdmission({ worldId, timelineId, spaceId }, source, row);
  const answer = await admitSpaceSpend(grant, globalThis.fetch, caller.usageSecret);
  if (answer.admitted) return { admitted: true, settle, calls: grant.admission.calls ?? 1 };
  if (grant.decision === "admitted") await settle(NO_CALL, 0);
  return answer;
}

/** Makes `call` only once admitted, and settles what it says it spent; a throw settles as unknown. */
export async function admittedCall<T>(
  caller: SpaceCaller,
  call: () => Promise<{ readonly value: T; readonly usage: Usage; readonly cost?: number | null }>,
): Promise<T> {
  const answer = await holdSpaceCall(caller);
  if (!answer.admitted) {
    const { worldId } = caller.scope;
    console.warn(
      JSON.stringify({
        event: "usage-refused",
        source: caller.source,
        worldId,
        cause: answer.cause,
      }),
    );
    throw new UsageRefused(answer.cause);
  }
  let spent: { usage: Usage; cost?: number | null } = { usage: UNKNOWN_CALL };
  try {
    const made = await call();
    spent = made;
    return made.value;
  } finally {
    await answer.settle?.(spent.usage, spent.cost ?? null);
  }
}

export type ObjectGateway = Pick<ModelGateway, "generateObject" | "inspect">;

/** A gateway whose every structured call, each fallback route's too, is admitted first and settled after. */
export function admittedGateway(gateway: ObjectGateway, caller: SpaceCaller): ObjectGateway {
  return {
    inspect: (alias) => gateway.inspect(alias),
    generateObject: (request, signal) =>
      admittedCall(caller, async () => {
        const fallbacks: AdmissionAnswer[] = [];
        try {
          const value = await gateway.generateObject(
            {
              ...request,
              admitFallback: async (route) => {
                if (request.admitFallback && !(await request.admitFallback(route))) return false;
                const hold = await holdSpaceCall(caller);
                fallbacks.push(hold);
                return hold.admitted;
              },
            },
            signal,
          );
          return { value, usage: talkUsage(value.record), cost: value.record.costMicrousd };
        } finally {
          // The first hold settles what every route spent; these only kept room for theirs.
          for (const hold of fallbacks) if (hold.admitted) await hold.settle?.(NO_CALL, 0);
        }
      }),
  };
}

/** Counts what no gateway called for, such as a picture's calls, by feature, day and world. */
export async function countCall(
  { connect, scope }: Pick<SpaceCaller, "connect" | "scope">,
  feature: string,
  call: {
    readonly alias: string;
    readonly completed: boolean;
    readonly costMicrousd?: number;
    /** Provider calls made together under this one cost; one when absent. */
    readonly calls?: number;
  },
): Promise<void> {
  const calls = call.calls ?? 1;
  const callId = crypto.randomUUID();
  const costMicrousd = call.costMicrousd ?? null;
  const entry = {
    invocationId: crypto.randomUUID(),
    callId,
    traceId: freshTraceId(),
    commandId: null,
    evidence: JSON.stringify({
      feature,
      alias: call.alias,
      reservedMicrousd: 0,
      costMicrousd,
      ...(calls > 1 && { calls }),
      requestSha256: sha256Hex(new TextEncoder().encode(callId)),
      decision: call.completed ? "completed" : "failed",
      attempts: [],
      outputSha256: null,
    }),
  };
  await recordModelCost(
    feature,
    callId,
    "accounting",
    costMicrousd,
    { ...UNKNOWN_CALL, calls },
    () => appendFeatureCall(connect, scope, entry),
  );
}

/** Admits, makes, settles and counts one provider call that no gateway made. */
export function countedCall<T>(
  caller: SpaceCaller,
  feature: string,
  alias: string,
  invoke: () => Promise<T>,
  /** Tokens the provider reported; none for a call not priced in tokens. */
  inputTokens: (value: T) => number | null = () => 0,
): Promise<T> {
  return admittedCall(caller, async () => {
    let completed = false;
    try {
      const value = await invoke();
      completed = true;
      return { value, usage: { calls: 1, inputTokens: inputTokens(value), outputTokens: 0 } };
    } finally {
      await countCall(caller, feature, { alias, completed });
    }
  });
}
