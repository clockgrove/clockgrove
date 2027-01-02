import { Buffer } from "node:buffer";
import {
  decodeOpaqueId,
  type MediaProviderRefusal,
  PAINTING_RECIPE,
  type PaintingScene,
} from "@clockgrove/contracts";
import {
  joinsWorldCommandGroup,
  type PostgreSqlClient,
  withClientTransaction,
} from "@clockgrove/persistence";
import { NO_CALL } from "./cost-totals.js";
import { admissionCause, type MakingCause, makingCause } from "./media-failure.js";
import { type MadeSound, type Recordings, type SoundCache, soundShelf } from "./sound-shelf.js";
import {
  BOARD_CALLS,
  countCall,
  holdSpaceCall,
  type JobCalls,
  type SpaceCaller,
} from "./space-spend.js";

type Connection = <T>(run: (client: PostgreSqlClient) => Promise<T>) => Promise<T>;

export interface ShelfPrivacy {
  personal: boolean;
  personas: string[];
  things: string[];
  persona?: string;
}

export interface MediaRequest {
  readonly soundModel?: string;
  readonly sourceEvents?: readonly string[];
  readonly things?: readonly string[];
  readonly shelf?: ShelfPrivacy & { scene: PaintingScene; readerModel: string };
  /** Stable authenticated holder, scoped to the membership. */
  readonly holder: string;
  readonly medium: "picture" | "sound";
  /** Server digest of the selected turn, form, facts and presentation inputs. */
  readonly moment: string;
  readonly limitMicrousd: number;
  readonly automatic: boolean;
  /** The provider calls the job may make with its reader still to try on the board; one when absent. */
  readonly calls?: JobCalls;
  readonly collect?: boolean;
  /** Recheck the same holder's access to this moment, including after a long job. */
  allowed(): Promise<boolean>;
}

interface MediaBill {
  readonly made?: MadeSound[] | undefined;
  readonly providerRefusal?: MediaProviderRefusal | undefined;
  readonly reader?: unknown;
  readonly qualifiedReader?: unknown;
  readonly checkFailure?: unknown;
  readonly rejection?: "budget" | "busy";
  readonly cause?: MakingCause | undefined;
  readonly drawing?: Uint8Array;
  readonly spentMicrousd: number | "unknown";
  /** The provider calls it made. Absent from a lost answer, which counts all it was admitted. */
  readonly calls?: number | undefined;
  /** Only checked, finished results are reusable. */
  readonly frame?: Uint8Array;
}

export type Outcome =
  | { status: "kept" | "made"; frame: Uint8Array }
  | { status: "refused" | "superseded" | "paused" | "spent" | "attempted" | "busy" | "pending" }
  /** The world's mode, a budget or its admission hook refused the call, for this cause. */
  | { status: "withheld"; cause: string }
  | { status: "failed"; attempt?: string; cause: MakingCause; drawing?: Uint8Array };

/** One invocation per request. A dead host leaves a full charge and no queued work. */
export function worldMediaStore(
  connect: Connection,
  world: { tenantId: string; worldId: string },
  allowanceMicrousd: number,
  sounds: SoundCache = new Map(),
  /** Whose mode, budgets and hook the store's calls answer to, beside its own allowance. */
  spender?: Pick<SpaceCaller, "scope" | "usageSecret">,
) {
  const { tenantId, worldId } = world;
  const authorization = {
    tenantId: decodeOpaqueId(tenantId, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
  } as const;

  function query(sql: string, values: readonly unknown[]) {
    return connect(async (client) => {
      if (joinsWorldCommandGroup(client)) throw new Error("Media requires an independent commit");
      const result = await withClientTransaction(client, { authorization }, () =>
        client.query(sql, [tenantId, worldId, ...values]),
      );
      return result.rows;
    });
  }

  async function transaction(sql: string, values: readonly unknown[]) {
    return (await query(sql, values))[0];
  }

  async function requestMedia(
    request: MediaRequest,
    run: (
      limitMicrousd: number,
      qualifiedReader?: string,
      recordings?: Recordings,
      limitCalls?: number,
    ) => Promise<MediaBill>,
  ): Promise<Outcome> {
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
    const { shelf } = request;
    if (shelf && (automatic || request.collect)) return { status: "refused" };
    const dispatch = request.collect ? null : crypto.randomUUID();
    const readerKey = shelf
      ? Buffer.from(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(
              JSON.stringify(["reader", shelf.readerModel, PAINTING_RECIPE]),
            ),
          ),
        ).toString("hex")
      : undefined;
    const admission = (
      shelf
        ? await transaction("SELECT * FROM clockgrove.begin_media_shelf($1,$2,$3,$4,$5,$6,$7,$8)", [
            holder,
            moment,
            dispatch,
            allowanceMicrousd,
            limitMicrousd,
            JSON.stringify({ ...shelf, readerKey }),
          ])
        : await transaction(
            "SELECT * FROM clockgrove.begin_world_media($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
            [
              holder,
              medium,
              moment,
              dispatch,
              allowanceMicrousd,
              limitMicrousd,
              automatic,
              request.things ?? [],
              request.sourceEvents ?? [],
            ],
          )
    ) as
      | { status: "kept"; result: Uint8Array }
      | { status: "failed"; failure_reason: string }
      | {
          status: "paused" | "spent" | "attempted" | "busy" | "pending" | "refused" | "reserved";
          qualified?: boolean;
        };
    if (admission.status === "kept")
      return (await request.allowed())
        ? { status: "kept", frame: admission.result }
        : { status: "refused" };
    if (admission.status === "failed") {
      const cause = makingCause(admission.failure_reason);
      if (medium === "picture")
        console.warn(JSON.stringify({ event: "picture-failed", source: "shelf", reason: cause }));
      return { status: "failed", cause };
    }
    if (admission.status !== "reserved") return { status: admission.status };

    if (!dispatch) return { status: "refused" };
    // A shelf read precedes any spend. Only an interrupted command has unknown cost.
    let bill: MediaBill = { spentMicrousd: 0 };
    const cold = request.calls;
    const asked =
      cold && admission.qualified
        ? { least: cold.least - BOARD_CALLS.least, most: cold.most - BOARD_CALLS.most }
        : cold;
    const hold =
      spender &&
      (await holdSpaceCall({
        ...spender,
        connect,
        source: "media",
        ...(asked && { calls: asked }),
      }));
    if (hold?.admitted === false) {
      const refusal = admissionCause(hold.cause);
      await (shelf
        ? transaction("SELECT clockgrove.finish_media_shelf($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
            dispatch,
            0,
            null,
            refusal,
            readerKey,
            null,
            null,
          ])
        : transaction("SELECT clockgrove.finish_world_media($1,$2,$3,$4,$5,$6)", [
            dispatch,
            0,
            null,
            refusal,
          ]));
      return { status: "withheld", cause: hold.cause };
    }
    try {
      const model = medium === "sound" && request.soundModel;
      const cues = model ? await soundShelf(query, sounds, tenantId, dispatch, model) : undefined;
      bill = { spentMicrousd: "unknown" };
      bill = await run(
        limitMicrousd,
        admission.qualified ? shelf?.readerModel : undefined,
        cues?.recordings,
        hold?.calls,
      );
      if (bill.made?.length) {
        try {
          await cues?.keep(bill.made);
        } catch {
          // Settlement still needs the finished play and its exact bill.
          console.warn(JSON.stringify({ event: "sound-shelf-write-failed" }));
        }
      }
    } catch (error) {
      bill = {
        spentMicrousd: bill.spentMicrousd,
        cause: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "failed",
      };
    }
    const spent = bill.spentMicrousd;
    const cost =
      typeof spent === "number" &&
      Number.isSafeInteger(spent) &&
      spent >= 0 &&
      spent <= limitMicrousd
        ? spent
        : null;
    const calls = bill.calls ?? (spent === 0 ? 0 : (hold?.calls ?? 1));
    if (spender && calls > 0)
      await countCall({ connect, scope: spender.scope }, `media-${medium}`, {
        alias: `media.${medium}`,
        completed: bill.frame !== undefined,
        calls,
        ...(cost === null ? {} : { costMicrousd: cost }),
      });
    // Pictures and sounds are not priced in tokens.
    await hold?.settle?.(calls === 0 ? NO_CALL : { calls, inputTokens: 0, outputTokens: 0 }, cost);
    const frame = bill.frame;
    const cause = bill.providerRefusal ?? bill.rejection ?? bill.cause ?? "failed";
    if (shelf) {
      const failure = bill.checkFailure;
      // The factory echoes a reused qualification even if another job has since revoked it.
      const passedBoard =
        !admission.qualified &&
        bill.reader === shelf.readerModel &&
        bill.qualifiedReader === bill.reader;
      const qualified =
        failure === "mismatch" || failure === "cant-tell" || failure === "unqualified"
          ? false
          : passedBoard
            ? true
            : null;
      const { settled } = (await transaction(
        "SELECT clockgrove.finish_media_shelf($1,$2,$3,$4,$5,$6,$7,$8,$9) AS settled",
        [
          dispatch,
          cost,
          frame ?? null,
          frame ? null : cause === "budget" && !bill.rejection ? "budget-spent" : cause,
          readerKey,
          qualified,
          bill.providerRefusal ?? null,
        ],
      )) as { settled: boolean };
      if (!settled) return { status: "refused" };
      if (bill.rejection === "budget") return { status: "spent" };
      if (bill.rejection === "busy") return { status: "busy" };
      if (!frame)
        return {
          status: "failed",
          attempt: dispatch,
          cause,
          ...(bill.drawing && { drawing: bill.drawing }),
        };
      return (await request.allowed()) ? { status: "made", frame } : { status: "refused" };
    }
    const { current } = (await transaction(
      "SELECT clockgrove.finish_world_media($1,$2,$3,$4,$5,$6) AS current",
      [dispatch, cost, frame ?? null, frame ? (bill.cause ?? null) : cause],
    )) as { current: boolean };
    if (bill.rejection === "busy") return { status: "busy" };
    if (!current) return { status: "superseded" };
    if (!frame) return { status: "failed", cause };
    return (await request.allowed()) ? { status: "made", frame } : { status: "refused" };
  }

  return Object.assign(requestMedia, {
    async beginTurn(timeline: string, holder: string, clip: string, things: readonly string[]) {
      await transaction("SELECT * FROM clockgrove.turn_media_request($1,$2,$3,$4,'begin',$5,$6)", [
        timeline,
        holder,
        clip,
        things,
      ]);
    },
    async finishTurn(timeline: string, holder: string, clip: string, content: string) {
      await transaction(
        "SELECT * FROM clockgrove.turn_media_request($1,$2,$3,$4,'finish',$5,'{}',$6)",
        [timeline, holder, clip, content],
      );
    },
    async collectTurn(timeline: string, holder: string, clip: string) {
      const row = (await transaction(
        "SELECT * FROM clockgrove.turn_media_request($1,$2,$3,$4,'collect',$5)",
        [timeline, holder, clip],
      )) as { result: string | null } | undefined;
      return row?.result;
    },
    async readyTurn(timeline: string, holder: string, after: string | undefined) {
      const [row, more] = (await query(
        "SELECT * FROM clockgrove.turn_media_request($1,$2,$3,$4,'ready',$5)",
        [timeline, holder, after ?? null],
      )) as { result: string | null; checkpoint: string }[];
      return {
        hasMore: !!more,
        position: row?.checkpoint ?? after ?? "0",
        ...(row?.result && { clip: row.result }),
      };
    },
    async shipped(kind: "painting" | "sound", cost: number | null) {
      await transaction("SELECT clockgrove.shipped_media($1,$2,$3,$4)", [kind, cost]);
    },
    async tellFailure(job: string, holder: string) {
      const result = (await transaction(
        "SELECT clockgrove.tell_media_failure($1,$2,$3,$4) AS told",
        [job, holder],
      )) as { told: boolean };
      return result.told;
    },
    async eraseThing(id: string) {
      await transaction("SELECT clockgrove.delete_media_shelf_thing($1,$2,$3)", [id]);
    },
  });
}
