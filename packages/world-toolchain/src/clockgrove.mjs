#!/usr/bin/env node
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArguments } from "../../simulator/cli/args.ts";
import { EXIT_CODES, encodeEnvelope, failed, succeed } from "../../simulator/cli/envelope.ts";

const args = process.argv.slice(2);
const started = performance.now();
if (args[0] === "media") {
  const { media } = await import("./media.mjs");
  try {
    await media(args.slice(1));
  } catch (error) {
    console.error("clockgrove media:", error.message);
    process.exitCode = 1;
  }
} else if (args[0] === "world" && args[1] === "playtest") {
  const { playtest } = await import("./playtest.mjs");
  process.exitCode = await playtest(args.slice(2));
} else if (args[0] === "dev" || (args[0] === "world" && args[1] === "dev")) {
  process.argv.splice(2, args[0] === "dev" ? 1 : 2);
  await import(new URL("./local/dev-world.mjs", import.meta.url).href);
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
  const check = BRIEF_COMMANDS.get("brief check");
  const build = PACK_COMMANDS.get("pack build");
  if (!check || !build) throw new Error("Missing world check commands");
  return new Map([
    [
      "world check",
      {
        options: ["--brief", "--pack", "--out"],
        /** @param {import("../../simulator/cli/args.ts").Options} options */
        async run(options) {
          const checked = await check.run(options);
          if (checked.status !== "ok") return checked;
          return build.run(options);
        },
      },
    ],
  ]);
}

async function packCommands() {
  const { livingCommands } = await import("./living-checks.ts");
  const { PACK_COMMANDS } = await import("../../simulator/cli/commands/pack.ts");
  return livingCommands(new Map(PACK_COMMANDS), async (...args) =>
    (await import("./golden.mjs")).walkthrough(...args),
  ).set("pack check", {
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
