#!/usr/bin/env node
import { performance } from "node:perf_hooks";
import { parseArguments } from "../../simulator/cli/args.ts";
import { BRIEF_COMMANDS } from "../../simulator/cli/commands/brief.ts";
import { PACK_COMMANDS } from "../../simulator/cli/commands/pack.ts";
import { EXIT_CODES, encodeEnvelope } from "../../simulator/cli/envelope.ts";

const args = process.argv.slice(2);
const started = performance.now();
try {
  const parsed = parseArguments(args, new Map([...BRIEF_COMMANDS, ...PACK_COMMANDS]));
  const outcome = parsed.ok ? await parsed.spec.run(parsed.options) : parsed.outcome;
  process.stdout.write(
    encodeEnvelope(args.slice(0, 2).join(" "), outcome, {
      runtime: `node/${process.version}`,
      durationMs: Math.round(performance.now() - started),
      peakMemoryBytes: process.resourceUsage().maxRSS * 1024,
      peakMemoryNullReason: null,
      ...outcome.observed,
    }),
  );
  process.exitCode = EXIT_CODES[outcome.status];
} catch (error) {
  console.error(`clockgrove: internal defect: ${error instanceof Error ? error.stack : error}`);
  process.exitCode = 70;
}
