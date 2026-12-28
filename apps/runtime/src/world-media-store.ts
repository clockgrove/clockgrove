import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  joinsWorldCommandGroup,
  type PostgreSqlClient,
  withClientTransaction,
} from "@clockgrove/persistence";

type Connection = <T>(run: (client: PostgreSqlClient) => Promise<T>) => Promise<T>;

export interface MediaRequest {
  /** Stable authenticated holder, scoped to the game or membership. */
  readonly holder: string;
  readonly medium: "picture" | "sound";
  /** Server digest of the selected turn, form, facts and presentation inputs. */
  readonly moment: string;
  readonly limitMicrousd: number;
  readonly automatic: boolean;
  readonly collect?: boolean;
  /** Recheck the same holder's access to this moment, including after a long job. */
  allowed(): Promise<boolean>;
}

interface MediaBill {
  readonly spentMicrousd: number | "unknown";
  /** Only checked, finished results are reusable. */
  readonly frame?: Uint8Array;
}

export type Outcome =
  | { status: "kept" | "made"; frame: Uint8Array }
  | { status: "refused" | "superseded" | "spent" | "attempted" | "pending" | "failed" };

/** One invocation per request. A dead host leaves a full charge and no queued work. */
export function worldMediaStore(
  connect: Connection,
  world: { tenantId: string; worldId: string },
  allowanceMicrousd: number,
) {
  const { tenantId, worldId } = world;
  const authorization = {
    tenantId: decodeOpaqueId(tenantId, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
  } as const;

  function transaction(sql: string, values: readonly unknown[]) {
    return connect(async (client) => {
      if (joinsWorldCommandGroup(client)) throw new Error("Media requires an independent commit");
      const result = await withClientTransaction(client, { authorization }, () =>
        client.query(sql, [tenantId, worldId, ...values]),
      );
      return result.rows[0];
    });
  }

  return async (
    request: MediaRequest,
    run: (limitMicrousd: number) => Promise<MediaBill>,
  ): Promise<Outcome> => {
    const { holder, medium, moment, limitMicrousd, automatic } = request;
    if (
      !Number.isSafeInteger(limitMicrousd) ||
      limitMicrousd <= 0 ||
      !Number.isSafeInteger(allowanceMicrousd) ||
      allowanceMicrousd < 0 ||
      !holder ||
      !moment ||
      !(await request.allowed())
    )
      return { status: "refused" };
    const dispatch = request.collect ? null : crypto.randomUUID();
    const admission = (await transaction(
      "SELECT * FROM clockgrove.begin_world_media($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [holder, medium, moment, dispatch, allowanceMicrousd, limitMicrousd, automatic],
    )) as
      | { status: "kept"; result: Uint8Array }
      | { status: "spent" | "attempted" | "pending" | "refused" | "reserved" };
    if (admission.status === "kept")
      return (await request.allowed())
        ? { status: "kept", frame: admission.result }
        : { status: "refused" };
    if (admission.status !== "reserved") return { status: admission.status };

    if (!dispatch) return { status: "refused" };
    let bill: MediaBill;
    try {
      bill = await run(limitMicrousd);
    } catch {
      bill = { spentMicrousd: "unknown" };
    }
    const spent = bill.spentMicrousd;
    const cost =
      typeof spent === "number" &&
      Number.isSafeInteger(spent) &&
      spent >= 0 &&
      spent <= limitMicrousd
        ? spent
        : null;
    const frame = bill.frame;
    const { current } = (await transaction(
      "SELECT clockgrove.finish_world_media($1,$2,$3,$4,$5) AS current",
      [dispatch, cost, frame ?? null],
    )) as { current: boolean };
    if (!current) return { status: "superseded" };
    if (!frame) return { status: "failed" };
    return (await request.allowed()) ? { status: "made", frame } : { status: "refused" };
  };
}
