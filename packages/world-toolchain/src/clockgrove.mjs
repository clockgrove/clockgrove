#!/usr/bin/env node
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArguments } from "../../simulator/cli/args.ts";
import { EXIT_CODES, encodeEnvelope, failed, succeed } from "../../simulator/cli/envelope.ts";

const args = process.argv.slice(2);
const started = performance.now();
if (args[0] === "world" && args[1] === "dev") {
  process.argv.splice(2, 2);
  await import(new URL("./local/dev-world.mjs", import.meta.url).href);
} else if (args[0] === "world" && args[1] === "game") {
  const { privateGameCommand } = await import("../../simulator/cli/commands/winnability.ts");
  const command = privateGameCommand(async (definition) => {
    const { serveGame } = await import("../../../apps/runtime/local/serve-game.ts");
    await serveGame(definition);
    return succeed(null);
  });
  const parsed = parseArguments(args, new Map([["world game", command]]));
  const outcome = parsed.ok ? await command.run(parsed.options) : parsed.outcome;
  // The MCP transport owns stdout, even on a refusal.
  if (outcome.refusal) console.error(JSON.stringify(outcome.refusal));
  process.exitCode = EXIT_CODES[outcome.status];
} else
  try {
    const commands =
      args[0] === "brief"
        ? (await import("../../simulator/cli/commands/brief.ts")).BRIEF_COMMANDS
        : args[0] === "pack"
          ? await packCommands()
          : args[0] === "world"
            ? await worldCommands()
            : new Map();
    const parsed = parseArguments(args, commands);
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

async function worldCommands() {
  const [{ BRIEF_COMMANDS }, { PACK_COMMANDS }] = await Promise.all([
    import("../../simulator/cli/commands/brief.ts"),
    import("../../simulator/cli/commands/pack.ts"),
  ]);
  return new Map([
    [
      "world check",
      {
        options: ["--brief", "--pack", "--out"],
        async run(options) {
          const checked = await BRIEF_COMMANDS.get("brief check").run(options);
          if (checked.status !== "ok") return checked;
          return PACK_COMMANDS.get("pack build").run(options);
        },
      },
    ],
  ]);
}

async function packCommands() {
  const { PACK_COMMANDS } = await import("../../simulator/cli/commands/pack.ts");
  return new Map(PACK_COMMANDS).set("pack check", {
    options: ["--pack"],
    async run(options) {
      const { checkExternalPack } = await import("../../simulator/test/conformance/external.ts");
      const { ConformanceFailure } = await import("../../simulator/test/conformance/failure.ts");
      try {
        const reports = await checkExternalPack(resolve(options["--pack"]));
        // The canonical envelope represents numbers as safe integers.
        return succeed({
          reports: reports.map((report) => ({
            ...report,
            durationMs: Math.round(report.durationMs),
          })),
        });
      } catch (error) {
        if (!(error instanceof ConformanceFailure)) throw error;
        return failed({ code: error.problems[0].check, path: "--pack", message: error.message });
      }
    },
  });
}
