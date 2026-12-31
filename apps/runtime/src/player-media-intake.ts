import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { type BringingCap, decodeBringingCap, record } from "@clockgrove/contracts";
import type { R2ObjectEraser } from "@clockgrove/persistence";
import {
  installAuthorization,
  type PostgreSqlClient,
  type R2BucketLike,
  sha256Hex,
} from "@clockgrove/persistence";
import { NO_CALL } from "./cost-totals.js";
import { checkUpload } from "./media-container.js";
import type { PlayerMediaAccess } from "./player-media.js";
import {
  MAX_WORDS,
  type MediaFilters,
  type MediaKeep,
  type MediaKind,
  type MediaLimits,
  type MediaUploadAnswer,
  PostgreSqlMediaItems,
  PostgreSqlMediaUploads,
  readCapped,
  refusedUpload,
  validTimes,
  type WorldMode,
} from "./player-media.js";
import { playerMediaStore } from "./player-media-store.js";
import { countCall, holdSpaceCall, type JobCalls, type SpaceCaller } from "./space-spend.js";
import type { RuntimeScope } from "./types.js";
import { callsOf } from "./world-media.js";

/**
 * The provider calls a check may make. A recording is written down and screened, and filtered when a
 * filter that asks a model is on. A photo is sorted by four calls, described, and that screened; one
 * with readable text has the text screened, and filtered when the hate filter is on.
 */
function checkCalls(kind: MediaKind, { violence, hate }: MediaFilters): JobCalls {
  if (kind === "photo") return { least: 6, most: hate ? 8 : 7 };
  const calls = violence || hate ? 3 : 2;
  return { least: calls, most: calls };
}

export interface Intake {
  connect: Parameters<typeof playerMediaStore>[0];
  bucket: Pick<R2BucketLike, "put">;
  slot(): Parameters<typeof checkUpload>[0];
  allowanceMicrousd: number;
  limitMicrousd: number;
  usageSecret?: string;
  providers: {
    judge: object;
    describe?: object;
    allowUnmatchedPhotos?: boolean;
    transcribe?: string;
    billing?: object;
  };
}

export interface Upload {
  sender: string;
  authorization: RuntimeAuthorizationContext;
  scope: RuntimeScope;
  upload: string;
  kind: MediaKind;
  mode: WorldMode;
  filters: MediaFilters;
  keep: MediaKeep;
  current(): Promise<{ keep: MediaKeep; limits: MediaLimits } | undefined>;
  body: ReadableStream<Uint8Array>;
  signal: AbortSignal;
}

// Only the command's reply is buffered. Bound it by frameLimit in the factory runner.
async function checked(response: Response, kind: MediaKind, keep: MediaKeep) {
  if (!response.ok) throw new Error("Check unavailable");
  const frame = await readCapped(response, 32 * 1024 * 1024);
  const end = frame?.indexOf(10) ?? -1;
  if (!frame || end < 1) throw new Error("Missing check result");
  const header = record(JSON.parse(new TextDecoder().decode(frame.subarray(0, end))), "check");
  const bytes = frame.subarray(end + 1);
  const { words, times, category, spentMicrousd } = header;
  const calls = callsOf(header.calls);
  const cost = typeof spentMicrousd === "number" ? spentMicrousd : ("unknown" as const);
  if (header.error === "media-refused" && typeof category === "string" && !bytes.length)
    return { status: "refused", category, cost, calls } as const;
  const contentType = kind === "sound" ? "audio/mp4" : "image/jpeg";
  if (
    header.status !== "passed" ||
    header.error !== undefined ||
    typeof words !== "string" ||
    !words.trim() ||
    words.length > MAX_WORDS ||
    (times !== undefined && (kind !== "sound" || !validTimes(times, words))) ||
    (keep === "file"
      ? !bytes.length || header.type !== contentType
      : bytes.length || header.type !== undefined)
  )
    throw new Error("Invalid check result");
  return { status: "passed", words, times, bytes, contentType, cost, calls } as const;
}

export async function checkPlayerMedia(
  intake: Intake,
  input: Upload,
  account: ReturnType<typeof playerMediaStore>,
  job: string,
  /** Called once the check has the whole file, from when it may cost. */
  sent?: () => void,
  /** The most provider calls the check may make. */
  limitCalls?: number,
) {
  const { kind, mode, filters, keep, body, signal } = input;
  const policy = {
    ...intake.providers,
    kind,
    mode,
    filters,
    keep,
    limitMicrousd: intake.limitMicrousd,
    limitCalls,
  };
  let complete = false;
  try {
    const response = await checkUpload(intake.slot(), policy, body, signal, () => {
      complete = true;
      sent?.();
    });
    if (response.status === 402)
      return { status: "refused", category: "budget", cost: 0, calls: 0 } as const;
    const result = await checked(response, kind, keep);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    // A broken stream cannot run a check. After EOF the command may have incurred a bill.
    if (!complete)
      await account.finish(job, input.sender, 0, {
        result: "refused",
        reason: "check-failed",
        appealable: false,
      });
    throw error;
  }
}

/** After consent and upload admission. The job identifies the clean object, item and
 * any appeal. Only the upload id comes from the player's existing status record. */
export async function takePlayerMedia(
  intake: Intake,
  input: Omit<Upload, "sender">,
): Promise<{ appealToken?: string }> {
  const { authorization, scope, upload, kind, mode, filters, keep } = input;
  const sender = authorization.principalId;
  const store = playerMediaStore(intake.connect, scope, intake.allowanceMicrousd);
  const job = await store.begin(sender, kind, mode, intake.limitMicrousd);
  if (!job) {
    await intake.connect((client) =>
      new PostgreSqlMediaUploads(client).answer(
        authorization,
        scope,
        upload,
        refusedUpload("budget"),
      ),
    );
    return {};
  }
  const caller: SpaceCaller = {
    connect: intake.connect,
    scope,
    source: "media",
    usageSecret: intake.usageSecret,
    authorization,
    calls: checkCalls(kind, filters),
  };
  const hold = await holdSpaceCall(caller);
  let result: Awaited<ReturnType<typeof checkPlayerMedia>>;
  if (hold.admitted) {
    let spent: number | "unknown" = 0;
    let calls: number | undefined;
    try {
      result = await checkPlayerMedia(
        intake,
        { ...input, sender },
        store,
        job,
        () => {
          spent = "unknown";
        },
        hold.calls,
      );
      spent = result.cost;
      calls = result.calls;
    } finally {
      const cost = spent === "unknown" ? null : spent;
      // A lost answer counts all it was admitted.
      const made = calls ?? (cost === 0 ? 0 : (hold.calls ?? 1));
      if (made > 0)
        await countCall(caller, "media-check", {
          alias: `media.check.${kind}`,
          completed: cost !== null,
          calls: made,
          ...(cost !== null && { costMicrousd: cost }),
        });
      await hold.settle?.(
        made === 0 ? NO_CALL : { calls: made, inputTokens: 0, outputTokens: 0 },
        cost,
      );
    }
  } else {
    const category = hold.cause === "usage_budget_exhausted" ? "budget" : "checks-off";
    result = { status: "refused", category, cost: 0, calls: 0 };
  }
  async function answer(client: PostgreSqlClient, outcome: MediaUploadAnswer) {
    const row = await new PostgreSqlMediaUploads(client).answerInTransaction(
      authorization,
      scope,
      upload,
      outcome,
    );
    if (!row || typeof row === "string" || row.kind !== kind)
      throw new Error("Upload no longer available");
  }
  if (result.status === "refused") {
    const outcome = refusedUpload(result.category);
    // As before, an unmatched photo has no clearance to appeal.
    const appealable =
      kind === "sound" && !["too-large", "budget", "busy", "checks-off"].includes(outcome.outcome);
    const settled = await store.finish(job, sender, result.cost, {
      result: "refused",
      reason: outcome.outcome,
      appealable,
      async record(client) {
        await installAuthorization(client, authorization);
        await answer(client, outcome);
      },
    });
    return settled && appealable ? { appealToken: job } : {};
  }
  const current = await input.current();
  const retain = keep === "file" && current?.keep === "file";
  const state = retain ? "kept" : "words";
  await store.finish(job, sender, result.cost, {
    result: retain ? "file" : "words",
    async record(client, key) {
      await installAuthorization(client, authorization);
      if (!current) {
        await answer(client, { state: "refused", outcome: "not-allowed" });
        return "discard";
      }
      const item = {
        item: job,
        kind,
        keep: retain ? ("file" as const) : ("words" as const),
        words: result.words,
        ...(result.times && { times: result.times }),
      };
      const saved = await new PostgreSqlMediaItems(client).keepInTransaction(
        authorization,
        scope,
        item,
        state,
        { limits: current.limits, upload },
      );
      if (saved !== state) {
        if (saved === "kept" || saved === "words") throw new Error("Unexpected player item");
        await answer(client, { state: "refused", outcome: saved.replace("_", "-") });
        return "discard";
      }
      await answer(client, { state: "passed", kind, item: job });
      if (retain)
        await intake.bucket.put(key, result.bytes, {
          sha256: await sha256Hex(result.bytes),
          httpMetadata: { contentType: result.contentType },
        });
      return undefined;
    },
  });
  return {};
}

export type PlayerMediaSettings = Pick<Intake, "providers" | "limitMicrousd" | "allowanceMicrousd">;
type Slot = ReturnType<Intake["slot"]>;
type Bucket = R2BucketLike & R2ObjectEraser;
export interface PlayerMediaEnvironment {
  readonly BRING_MEDIA?: string;
  PLAYER_MEDIA?: string;
  WORLD_MEDIA?: string;
  USAGE_WEBHOOK_SECRET?: string;
  ARTIFACTS_BUCKET?: Bucket;
  ASSETS_BUCKET?: Pick<R2BucketLike, "get">;
  MEDIA_CHECK_SLOT?: Slot | undefined;
  PLAYER_MEDIA_ASSET?: Slot | undefined;
  LOCAL_PLAYER_FILES?: Slot | undefined;
}

/** The world's `BRING_MEDIA` cap: unset reads as no cap, and an unreadable one as `invalid`. */
export function bringingCap(setting: string | undefined): BringingCap | "invalid" | undefined {
  if (setting === undefined || setting === "") return undefined;
  try {
    return decodeBringingCap(JSON.parse(setting), "BRING_MEDIA");
  } catch {
    return "invalid";
  }
}

export interface CappedPlayerMedia extends PlayerMediaAccess {
  readonly cap: BringingCap | undefined;
}

export function cappedPlayerMedia(
  env: PlayerMediaEnvironment,
  access: PlayerMediaAccess | undefined,
): CappedPlayerMedia | undefined {
  if (!access) return undefined;
  const cap = bringingCap(env.BRING_MEDIA);
  return { ...access, cap: cap === "invalid" ? { level: "off" } : cap };
}

// Miniflare's service boundary for a Node-supplied local bucket.
export function playerBucket(env: PlayerMediaEnvironment): Bucket | undefined {
  const files = env.LOCAL_PLAYER_FILES;
  if (!files) return env.ARTIFACTS_BUCKET;
  async function request(key: string, init?: RequestInit) {
    const response = await files!.fetch(new Request("https://storage/" + key, init));
    if (!response.ok && !(response.status === 404 && !init)) throw new Error("Storage unavailable");
    return response;
  }
  return {
    async get(key) {
      const r = await request(key);
      return r.ok ? r : null;
    },
    async put(key, body, options) {
      await request(key, {
        method: "PUT",
        body: new Uint8Array(body),
        headers: { "content-type": options.httpMetadata.contentType, sha256: options.sha256 },
      });
    },
    async delete(key) {
      await request(key, { method: "DELETE" });
    },
  };
}

export function playerMediaAccess(
  env: PlayerMediaEnvironment,
  connect: Intake["connect"],
  checkSlot?: Intake["slot"],
): PlayerMediaAccess | undefined {
  const bucket = playerBucket(env);
  if (!env.PLAYER_MEDIA || !bucket) return;
  try {
    const settings = JSON.parse(env.PLAYER_MEDIA) as PlayerMediaSettings;
    const paid = JSON.parse(env.WORLD_MEDIA || "{}").paid;
    const allowanceMicrousd = paid?.allowanceMicrousd ?? settings.allowanceMicrousd;
    if (
      !settings.providers?.judge ||
      !Number.isSafeInteger(allowanceMicrousd) ||
      allowanceMicrousd < 0 ||
      !Number.isSafeInteger(settings.limitMicrousd) ||
      settings.limitMicrousd <= 0
    )
      return;
    return {
      intake: {
        connect,
        bucket,
        allowanceMicrousd,
        limitMicrousd: settings.limitMicrousd,
        providers: settings.providers,
        ...(env.USAGE_WEBHOOK_SECRET && { usageSecret: env.USAGE_WEBHOOK_SECRET }),
        slot() {
          if (env.MEDIA_CHECK_SLOT) return env.MEDIA_CHECK_SLOT;
          if (!checkSlot) throw new Error("No check container");
          return checkSlot();
        },
      },
      async asset(id) {
        if (env.PLAYER_MEDIA_ASSET)
          return env.PLAYER_MEDIA_ASSET.fetch(
            new Request("https://assets/" + encodeURIComponent(id)),
          );
        const object = (await env.ASSETS_BUCKET?.get("media/" + id)) as {
          arrayBuffer(): Promise<ArrayBuffer>;
          httpMetadata?: { contentType?: string };
        } | null;
        const type = object?.httpMetadata?.contentType;
        return object && type
          ? new Response(await object.arrayBuffer(), { headers: { "content-type": type } })
          : new Response(null, { status: 404 });
      },
    };
  } catch {
    return;
  }
}

// The shared upload API used by the private game host.
export {
  answerMedia,
  answerUpload,
  carriesAsset,
  decodeMediaRequest,
  FINISHED_UPLOADS_KEPT,
  findersNotice,
  MEDIA_ROUTES,
  MEDIUM_KINDS,
  type MediaAnswer,
  type MediaItem,
  type MediaItemState,
  type MediaItems,
  type MediaKind,
  type MediaPath,
  type MediaReceipt,
  type MediaRoute,
  type MediaUploadRow,
  type MediaUploads,
  type MediaWorld,
  mediaFile,
  mediaOpening,
  NOT_OPENED,
  OPEN_WITHIN_S,
  type Openable,
  ownMedia,
  type PlayerMediaAccess,
  readMediaSettings,
  refusedUpload,
  type SentFile,
  sendFields,
} from "./player-media.js";
