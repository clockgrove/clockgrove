#!/usr/bin/env node
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { runCommand } from "../../simulator/cli/args.ts";
import { EXIT_CODES, encodeEnvelope, failed, succeed } from "../../simulator/cli/envelope.ts";

const args = process.argv.slice(2);
const started = performance.now();
if (args[0] === "media") {
  const { media } = await import("./media.mjs");
  try {
    await media(args.slice(1));
  } catch (error) {
    console.error("clockgrove media:", error.message);
    if (error.code?.startsWith("ERR_PARSE_ARGS_")) {
      console.error(
        args[1] === "scenes"
          ? "Usage: clockgrove media scenes --limit-microusd N [--pack DIR] [--media-file FILE] [--repaint KEY] [--referee-script FILE]"
          : `Usage: clockgrove media draw|sound PLACE [--pack DIR] [--media-file FILE] [--out FILE]
       clockgrove media paint PLACE --limit-microusd N [--pack DIR] [--media-file FILE] [--out FILE]
       clockgrove media line WORDS --limit-microusd N [--voice NAME] [--out FILE]
       clockgrove media check FILE [--limit-microusd N] [--allow-unmatched-photos]`,
      );
    }
    process.exitCode = 1;
  }
} else if (args[0] === "world" && args[1] === "playtest") {
  const { playtest } = await import("./playtest.mjs");
  process.exitCode = await playtest(args.slice(2));
} else if (
  args[0] === "dev" ||
  (args[0] === "world" && (args[1] === "dev" || args[1] === "clear-private"))
) {
  process.argv.splice(2, args[0] === "dev" || args[1] === "clear-private" ? 1 : 2);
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
    const outcome = await runCommand(args, commands);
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
      const { checkExternalPackWithFindings } = await import(
        "../../simulator/test/conformance/external.ts"
      );
      const { ConformanceFailure } = await import("../../simulator/test/conformance/failure.ts");
      try {
        const { reports, ...advice } = await checkExternalPackWithFindings(
          resolve(options["--pack"]),
        );
        // The canonical envelope represents numbers as safe integers.
        return succeed({
          ...advice,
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
