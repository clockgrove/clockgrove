import "../../../scripts/feature-lists.mjs";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { API } from "@typescript/native/unstable/sync";

const hostConfig = path.resolve("tsconfig.host.node24.json");
const packageConfig = path.resolve("tsconfig.node24.json");
// The checks share restores this directory from main, even when Turbo
// needs to run the enclosing package task again.
const cache = "../../.turbo/cache/clockgrove-host";
let scratch;
const api = new API();
try {
  checkHost();
} finally {
  api.close();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
}

function checkHost() {
  const snapshot = api.updateSnapshot({ openProjects: [hostConfig, packageConfig] });
  const host = snapshot.getProject(hostConfig);
  report(host.program.getConfigFileParsingDiagnostics());
  const files = host.program.getSourceFileNames();
  // The preceding tsc in the package check already checked these sources with
  // strict inference and the same Node 24 types. Other packages use Node 26.
  const covered = new Set(snapshot.getProject(packageConfig).program.getSourceFileNames());
  const uncovered = files.filter((file) => !covered.has(file));
  const stamp = `${cache}/success`;
  const key = fingerprint(files, host.compilerOptions, uncovered);
  if (existsSync(stamp) && readFileSync(stamp, "utf8") === key) return;

  // Asking for all diagnostics here would check the engine with implicit any
  // allowed, changing inference (for example, empty arrays become never[]).
  for (const file of uncovered) {
    if (/\.[cm]?jsx?$/u.test(file)) checkFile(host.program, file);
  }
  const remaining = uncovered.filter(isTypeScript);
  if (remaining.length) {
    // Keep JS out of the strict program. Engine imports of untyped JS rely
    // on the same missing-declaration diagnostics as their owning packages.
    mkdirSync(".turbo", { recursive: true });
    scratch = mkdtempSync(".turbo/engine-");
    const config = path.resolve(scratch, "tsconfig.json");
    writeFileSync(
      config,
      JSON.stringify({
        extends: packageConfig,
        compilerOptions: { allowJs: false, checkJs: false },
        include: [],
        files: remaining,
      }),
    );
    const { program } = api.updateSnapshot({ openProjects: [config] }).getProject(config);
    report(program.getConfigFileParsingDiagnostics());
    report(program.getProgramDiagnostics());
    report(program.getGlobalDiagnostics());
    for (const file of program.getSourceFileNames()) {
      if (isTypeScript(file) && !covered.has(file)) checkFile(program, file);
    }
  }
  if (!process.exitCode && process.env.TURBO_CACHE !== "local:r") {
    mkdirSync(cache, { recursive: true });
    writeFileSync(stamp, key);
  }
}

function isTypeScript(file) {
  return /\.[cm]?tsx?$/u.test(file) && !/\.d\.[cm]?ts$/u.test(file);
}

function checkFile(program, file) {
  report(program.getSyntacticDiagnostics(file));
  report(program.getSemanticDiagnostics(file));
}

// Turbo also invalidates the package for tests and unrelated transit changes.
// Resolve afresh so additions, removals and changes of import target count.
function fingerprint(files, options, uncovered) {
  const relative = (file) => path.relative(".", file);
  const hash = createHash("sha256").update(
    JSON.stringify([options, uncovered.map(relative)], (_, value) =>
      typeof value === "string" && path.isAbsolute(value) ? relative(value) : value,
    ),
  );
  const inputs = new Set([
    import.meta.filename,
    fileURLToPath(import.meta.resolve("@typescript/native/package.json")),
    ...files,
  ]);
  // NodeNext also reads package scopes to decide module format and exports.
  const directories = new Set();
  for (const file of files) {
    let directory = path.dirname(file);
    while (!directories.has(directory) && directory !== path.dirname(directory)) {
      directories.add(directory);
      const manifest = path.join(directory, "package.json");
      if (existsSync(manifest)) {
        inputs.add(manifest);
        break;
      }
      directory = path.dirname(directory);
    }
  }
  for (const file of inputs) {
    const content = readFileSync(file);
    hash.update(JSON.stringify([relative(file), content.length])).update(content);
  }
  return hash.digest("hex");
}

function report(errors) {
  for (const error of errors) {
    const file = error.fileName;
    const line = file && readFileSync(file, "utf8").slice(0, error.pos).split("\n").length;
    console.error(
      `${file ? `${path.relative(".", file)}:${line}: ` : ""}error TS${error.code}: ${error.text}`,
    );
    process.exitCode = 1;
  }
}
