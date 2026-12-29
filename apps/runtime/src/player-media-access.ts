import type { R2BucketLike, R2ObjectEraser } from "@clockgrove/persistence";
import type { DurableObjectNamespace } from "./cloudflare-entry.js";
import { withHyperdrivePostgreSqlClient } from "./hyperdrive-postgres.js";
import type { DeskAccess } from "./media-desk.js";
import type { Intake } from "./player-media-intake.js";

export type PlayerMediaSettings = Pick<Intake, "providers" | "limitMicrousd" | "allowanceMicrousd">;
type Slot = ReturnType<Intake["slot"]>;
type Bucket = R2BucketLike & R2ObjectEraser;
export interface PlayerMediaEnvironment {
  PLAYER_MEDIA?: string;
  WORLD_MEDIA?: string;
  HYPERDRIVE?: { connectionString: string };
  ARTIFACTS_BUCKET?: Bucket;
  ASSETS_BUCKET?: Pick<R2BucketLike, "get">;
  MEDIA_CHECK_CONTAINERS?: DurableObjectNamespace<Slot>;
  MEDIA_CHECK_SLOT?: Slot | undefined;
  PLAYER_MEDIA_BUCKET?: Bucket;
  PLAYER_MEDIA_ASSET?: Slot | undefined;
  LOCAL_PLAYER_FILES?: Slot | undefined;
}

// Miniflare's service boundary for a Node-supplied local bucket.
export function playerBucket(env: PlayerMediaEnvironment): Bucket | undefined {
  const files = env.LOCAL_PLAYER_FILES;
  if (!files) return env.PLAYER_MEDIA_BUCKET ?? env.ARTIFACTS_BUCKET;
  async function request(key: string, init?: RequestInit) {
    const response = await files!.fetch(new Request("https://storage/" + key, init));
    if (!response.ok && response.status !== 404) throw new Error("Storage unavailable");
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

export function playerMediaAccess(env: PlayerMediaEnvironment): DeskAccess | undefined {
  const bucket = playerBucket(env);
  if (!env.PLAYER_MEDIA || !bucket) return;
  try {
    const settings = JSON.parse(env.PLAYER_MEDIA) as PlayerMediaSettings;
    const paid = JSON.parse(env.WORLD_MEDIA ?? "{}").paid;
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
        connect: (run) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", run),
        bucket,
        allowanceMicrousd,
        limitMicrousd: settings.limitMicrousd,
        providers: settings.providers,
        slot() {
          if (env.MEDIA_CHECK_SLOT) return env.MEDIA_CHECK_SLOT;
          const slots = env.MEDIA_CHECK_CONTAINERS;
          if (!slots) throw new Error("No check container");
          return slots.get(slots.idFromName("check"));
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
