import "../../../scripts/feature-lists.mjs";
import ts from "typescript";

// The local host imports strict TypeScript from JavaScript. Keep the engine's
// strict inference while allowing implicit JS parameters as in the starter.
const config = ts.getParsedCommandLineOfConfigFile(
  "tsconfig.host.node24.json",
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: report,
  },
);
if (!config) process.exit(1);
for (const error of config.errors) report(error);
const host = ts.createProgram(config.fileNames, config.options);
const typed = [];
for (const file of host.getSourceFiles()) {
  if (file.isDeclarationFile) continue;
  if (/\.[cm]?tsx?$/.test(file.fileName)) {
    typed.push(file.fileName);
    continue;
  }
  for (const error of host.getSyntacticDiagnostics(file)) report(error);
  for (const error of host.getSemanticDiagnostics(file)) report(error);
}
const engine = ts.createProgram(typed, {
  ...config.options,
  noImplicitAny: true,
  allowJs: false,
  checkJs: false,
});
for (const error of ts.getPreEmitDiagnostics(engine)) report(error);

function report(error) {
  console.error(
    ts.formatDiagnostic(error, {
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      getCanonicalFileName: (name) => name,
      getNewLine: () => ts.sys.newLine,
    }),
  );
  process.exitCode = 1;
}
