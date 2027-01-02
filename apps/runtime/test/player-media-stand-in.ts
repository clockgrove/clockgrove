import type { R2BucketLike, R2ObjectEraser } from "@clockgrove/persistence";

export const PERSONAL_TEXT =
  "This photo shows readable personal details, so it was deleted and nothing was kept.";

/** Record the private check command's wire format and the world's object operations separately. */
export function standInMedia(words: (kind: string) => string) {
  const files = new Map<string, { bytes: Buffer; contentType: string }>();
  const intakes: { policy: Record<string, unknown>; bytes: Buffer }[] = [];
  const asked: string[] = [];
  const erased: string[] = [];
  const state = {
    down: false,
    meanwhile: async () => {},
    refuses: undefined as { category: string; reason?: string } | undefined,
    times: undefined as number[][] | undefined,
  };
  const slot = {
    async fetch(request: Request): Promise<Response> {
      if (state.down) return new Response(null, { status: 503 });
      const intake = { policy: {} as Record<string, unknown>, bytes: Buffer.alloc(0) };
      intakes.push(intake);
      const chunks: Uint8Array[] = [];
      try {
        for await (const chunk of request.body!) chunks.push(chunk);
      } finally {
        const frame = Buffer.concat(chunks);
        const end = frame.indexOf(10);
        if (end >= 0) {
          intake.policy = JSON.parse(frame.subarray(0, end).toString());
          intake.bytes = frame.subarray(end + 1);
        }
      }
      const { kind, keep } = intake.policy;
      const category =
        state.refuses?.category ??
        (intake.bytes.includes("personal") ? "personal-text" : undefined);
      const type = kind === "sound" ? "audio/mp4" : "image/jpeg";
      const file = keep === "file" && !category;
      const answer = category
        ? { error: "media-refused", category }
        : {
            status: "passed",
            words: words(String(kind)),
            times: state.times,
            ...(file && { type }),
          };
      return new Response(
        new Blob([
          JSON.stringify({ ...answer, spentMicrousd: 1 }) + "\n",
          ...(file ? [new Uint8Array(intake.bytes)] : []),
        ]),
      );
    },
  };
  function item(key: string) {
    if (!key.startsWith("player-media/")) throw new Error("Unexpected media key");
    if (state.down) throw new Error("Bucket unavailable");
    return key.slice("player-media/".length);
  }
  const bucket: R2BucketLike & R2ObjectEraser = {
    async put(key, value, options) {
      files.set(item(key), {
        bytes: Buffer.from(value),
        contentType: options.httpMetadata.contentType,
      });
    },
    async get(key) {
      const id = item(key);
      asked.push(id);
      const file = files.get(id);
      return file ? { arrayBuffer: async () => new Uint8Array(file.bytes).buffer } : null;
    },
    async delete(key) {
      const id = item(key);
      await state.meanwhile();
      files.delete(id);
      erased.push(id);
    },
  };
  // Leave room for failed checks that reserve their full limit during a journey.
  const settings = {
    providers: { judge: { model: "recorded", input: 1, output: 2 } },
    limitMicrousd: 10,
    allowanceMicrousd: 1000,
  };
  return {
    files,
    asked,
    erased,
    intakes,
    state,
    playerMedia: { settings, bucket, slot },
    settings: {
      PLAYER_MEDIA: JSON.stringify(settings),
      MEDIA_CHECK_SLOT: slot,
      ARTIFACTS_BUCKET: bucket,
    },
  };
}

import { PostgreSqlMediaUploads } from "../src/player-media.js";
import { takePlayerMedia } from "../src/player-media-intake.js";

/** Admit and check a file before exercising bring or withdrawal through the command owner. */
export async function passFile(
  uploads: ReturnType<typeof standInMedia>,
  connect: Parameters<typeof takePlayerMedia>[0]["connect"],
  scope: Parameters<typeof takePlayerMedia>[1]["scope"],
  authorization: Parameters<typeof takePlayerMedia>[1]["authorization"],
  kind: "photo" | "sound",
  keep: "file" | "words",
  file: Buffer,
) {
  const upload = crypto.randomUUID();
  const limits = { perVisitor: 20, worldTotal: 20 };
  const refused = await connect((client) =>
    new PostgreSqlMediaUploads(client).issue(
      authorization,
      scope,
      { id: upload, kind, lifetimeS: 600 },
      limits,
    ),
  );
  if (refused) throw new Error(String(refused));
  const { settings, bucket, slot } = uploads.playerMedia;
  await takePlayerMedia(
    { ...settings, connect, bucket, slot: () => slot },
    {
      authorization,
      scope,
      kind,
      keep,
      upload,
      mode: "invited",
      filters: { violence: false, hate: false, words: null },
      current: async () => ({ keep, limits }),
      body: new Blob([new Uint8Array(file)]).stream(),
      signal: new AbortController().signal,
    },
  );
  const row = await connect((client) =>
    new PostgreSqlMediaUploads(client).find(authorization, scope, upload),
  );
  if (!row?.item) throw new Error("File did not pass");
  return row.item;
}
