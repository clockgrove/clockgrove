// The compiler reads sources referenced by tests, but does not execute those tests.
// Ask TypeScript which files entered the program, including through path aliases.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

// Keep each large app and the toolchain's host builds in separate native
// sessions. The remaining projects fit together and share parsed sources.
function group(directory) {
  if (directory.startsWith("apps/")) return directory;
  if (directory === "packages/world-toolchain" || directory.startsWith("templates/")) return "host";
  return "packages";
}

if (import.meta.main) {
  const { API } = await import("@typescript/native/unstable/async");
  const openProjects = process.argv.slice(2);
  const api = new API({ cwd: process.cwd() });
  try {
    const snapshot = await api.updateSnapshot({ openProjects });
    const root = process.cwd();
    const lists = [];
    for (const config of openProjects) {
      const program = snapshot.getProject(config).program;
      const sources = await program.getSourceFileNames();
      lists.push(
        sources
          .map((file) => relative(root, file))
          .filter((file) => !file.startsWith("../") && !file.includes("node_modules/")),
      );
    }
    process.stdout.write(JSON.stringify(lists));
  } finally {
    await api.close();
  }
}

function relative(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

export function compilerSurvey(root, readsOf, packages) {
  const ts = createRequire(import.meta.url)("typescript");
  const checks = new Map();
  const projects = [];
  for (const [directory, { check: command }] of packages) {
    const reads = new Set();
    checks.set(directory, reads);
    const project = (name) => {
      const fileName = path.resolve(root, directory, name);
      projects.push({ directory, fileName, reads });
      const config = ts.getParsedCommandLineOfConfigFile(
        fileName,
        {},
        {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic(error) {
            throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
          },
        },
      );
      for (const file of config.options.configFile.extendedSourceFiles ?? [])
        reads.add(relative(root, file));
    };
    for (const part of command.split("&&")) {
      const [tool, ...args] = part.trim().split(/\s+/u);
      if (tool === "tsc") {
        const flag = args.findIndex((arg) => arg === "--project" || arg === "-p");
        project(flag === -1 ? "tsconfig.json" : args[flag + 1]);
      } else if (tool === "node") {
        const script = path.posix.join(directory, args[0]);
        reads.add(script);
        if (script === "scripts/check-package.mjs") project("tsconfig.json");
        for (const { candidate } of readsOf(script).values()) reads.add(candidate);
        if (script === "packages/world-toolchain/release/check-host.mjs")
          project("tsconfig.host.node24.json");
      } else throw new Error(`Unknown check command in ${directory}: ${part}`);
    }
  }
  for (const batch of Map.groupBy(projects, (p) => group(p.directory)).values()) {
    // Two Go workers and 150% heap growth reduced scheduling and GC cost
    // within #3264’s 1 GB limit. Scope both to the child and release the
    // whole snapshot before starting the next group.
    const lists = JSON.parse(
      execFileSync(process.execPath, [import.meta.filename, ...batch.map((p) => p.fileName)], {
        cwd: root,
        env: { ...process.env, GOMAXPROCS: "2", GOGC: "150" },
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
    for (const [index, { reads }] of batch.entries()) {
      for (const file of lists[index]) reads.add(file);
    }
  }
  return checks;
}
