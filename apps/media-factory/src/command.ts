import { validateAssets } from "./assets.js";
import { diagnostic, type Report } from "./diagnostics.js";
import { type Header, type Installation, run } from "./jobs.js";
import { MAX_BYTES } from "./ports.js";
import { ConfigError } from "./settings.js";

export async function command(
  job: string,
  input: AsyncIterable<Buffer> | Iterable<Buffer>,
  report?: Report,
) {
  const chunks: Buffer[] = [];
  let header: Record<string, unknown> | undefined;
  let length = 0;
  // Drain stdin even after the upload limit, keeping one extra byte to report too-large.
  for await (const chunk of input) {
    let rest: Buffer = chunk;
    if (!header) {
      const end = rest.indexOf(10);
      if (end < 0) {
        chunks.push(rest);
        continue;
      }
      chunks.push(rest.subarray(0, end));
      let value: unknown;
      try {
        value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
      } catch (error) {
        if (error instanceof SyntaxError || error instanceof TypeError)
          throw new ConfigError("header: expected UTF-8 JSON");
        throw error;
      }
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new ConfigError("header");
      header = value as Record<string, unknown>;
      chunks.length = 0;
      rest = rest.subarray(end + 1);
    }
    if (!rest.length) continue;
    if (job !== "check") throw new ConfigError("file");
    const limit = header.kind === "sound" ? MAX_BYTES.sound : MAX_BYTES.photo;
    if (length <= limit) {
      const kept = rest.subarray(0, limit + 1 - length);
      chunks.push(kept);
      length += kept.length;
    }
  }
  if (!header) throw new ConfigError("header");
  // Author-only command. Keep filenames out of job diagnostics and stderr.
  if (job === "validate-assets") {
    try {
      await validateAssets(header);
      return frame({ valid: true });
    } catch (error) {
      if (error instanceof ConfigError) return frame({ valid: false, reason: error.message });
      throw error;
    }
  }
  const file = Buffer.concat(chunks);
  // Private host signal after imports and input. Keep stdout exclusively for the frame.
  const { bytes, ...answer } = await run(
    job,
    header,
    file,
    () => {
      if (process.env.CLOCKGROVE_MEDIA_READY) process.stderr.write("READY\n");
    },
    report,
  );
  return frame(answer, bytes);
}

function frame(answer: Header, bytes?: Uint8Array) {
  const line = Buffer.from(JSON.stringify(answer) + "\n");
  return bytes ? Buffer.concat([line, bytes]) : line;
}
// Only the private container forks with an IPC channel. Never accept a provider job here.
function serveFree() {
  let art: { digest: string; cache: Installation; assets: Header } | undefined;
  process.on(
    "message",
    async ({ job, body, assets }: { job: string; body: Header; assets?: Header }) => {
      try {
        if (
          (job !== "draw" && !(job === "sound" && body.kind === "clip")) ||
          body.making !== undefined
        )
          throw new ConfigError("job");
        if (typeof body.digest === "string") {
          if (assets) art = { digest: body.digest, cache: {}, assets };
          if (!art || art.digest !== body.digest) throw new ConfigError("digest");
          body = { ...body, ...art.assets };
        }
        const { bytes, ...answer } = await run(
          job,
          body,
          Buffer.alloc(0),
          undefined,
          undefined,
          body.digest ? art?.cache : undefined,
        );
        const output = frame(answer, bytes);
        process.send?.(output.length <= 32 * 1024 * 1024 ? output : false);
      } catch {
        process.send?.(false);
      }
    },
  );
  process.on("disconnect", () => process.exit());
}

export async function main() {
  if (process.send && process.argv[2] === "free") return serveFree();
  const job = process.argv[2];
  try {
    if (process.argv.length !== 3 || !job) throw new ConfigError("job");
    process.stdout.write(await command(job, process.stdin, (message) => console.error(message)));
  } catch (error) {
    console.error(diagnostic(job, error));
    process.exitCode = 1;
  }
}
