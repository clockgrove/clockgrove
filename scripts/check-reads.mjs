// The compiler reads sources referenced by tests, but does not execute those tests.
// Ask TypeScript which files entered the program, including through path aliases.
import path from "node:path";
import ts from "typescript";
import "./feature-lists.mjs";

export function compilerSurvey(root, readsOf) {
  // Projects overlap heavily. Share parses only during this read-only survey.
  const sources = new Map();
  return (directory, command) => {
    const reads = new Set();
    const relative = (file) => path.relative(root, file).split(path.sep).join("/");
    const project = (name) => {
      const config = ts.getParsedCommandLineOfConfigFile(
        path.resolve(root, directory, name),
        {},
        {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic(error) {
            throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
          },
        },
      );
      for (const file of config.options.configFile.extendedSourceFiles ?? [])
        reads.add(relative(file));
      const host = ts.createCompilerHost(config.options);
      const parse = host.getSourceFile;
      host.getSourceFile = (file, options, ...rest) => {
        const key = JSON.stringify([
          file,
          options.languageVersion,
          options.impliedNodeFormat,
          options.jsDocParsingMode,
        ]);
        if (!sources.has(key)) sources.set(key, parse(file, options, ...rest));
        return sources.get(key);
      };
      const program = ts.createProgram(config.fileNames, config.options, host);
      for (const source of program.getSourceFiles()) {
        const file = relative(source.fileName);
        if (!file.startsWith("../") && !file.includes("node_modules/")) reads.add(file);
      }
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
    return reads;
  };
}
