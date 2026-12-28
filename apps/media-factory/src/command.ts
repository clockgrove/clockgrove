import { run } from "./jobs.js";
import { ConfigError } from "./settings.js";

async function main() {
  const job = process.argv[2];
  if (process.argv.length !== 3 || !job) throw new ConfigError("job");
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = Buffer.concat(chunks);
  const end = input.indexOf(10);
  if (end < 0) throw new ConfigError("header");
  const header: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(input.subarray(0, end)),
  );
  if (!header || typeof header !== "object" || Array.isArray(header))
    throw new ConfigError("header");
  const file = input.subarray(end + 1);
  if (file.length && job !== "check") throw new ConfigError("file");
  const { bytes, ...answer } = await run(job, header as Record<string, unknown>, file);
  const line = Buffer.from(JSON.stringify(answer) + "\n");
  process.stdout.write(bytes ? Buffer.concat([line, bytes]) : line);
}
try {
  await main();
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : "clockgrove-media failed");
  process.exitCode = 1;
}
