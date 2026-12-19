import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// What the published @clockgrove/client may hold, shared by pack.mjs, verify.mjs and check.mjs.

export const PACKAGE_NAME = "@clockgrove/client";

export const RUNNER = "dist/conformance.js";

/** Only the standalone process adapter needs Node built-ins. */
export function allowedImport(file, specifier) {
  if (file === RUNNER) return specifier === "node:child_process" || specifier === "node:readline";
  return specifier.startsWith("./") || specifier.startsWith("../");
}

/** Each module specifier a JavaScript file or declaration imports or re-exports. */
export function importSpecifiers(text) {
  const pattern =
    /^\s*(?:import|export)\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+)\s+from\s+"([^"]+)"|^\s*import\s+"([^"]+)"|\bimport\(\s*"([^"]+)"\s*\)/gmu;
  return [...text.matchAll(pattern)].map((match) => match[1] ?? match[2] ?? match[3]);
}

/** Engine contracts that must never be published (issue 668: the engine's internal contracts stay
 * private). Named by their contracts module, as the build places them under dist/protocol/. */
export const ENGINE_CONTRACTS = [
  "actor-address",
  "changesets",
  "cognition",
  "cognitive-events",
  "conformance",
  "execution-context",
  "graph",
  "ingestion",
  "journal-records",
  "protocol",
  "purchases",
  "trusted",
  "usage-admission",
  "usage-forwarding",
];

/** Runs npm with its cache and logs in `scratch`, so it never writes to the user's home: the npm
 * bundled with this Node when present (setup-node and Node installers lay it out this way), else
 * the `npm` on PATH. Throws with npm's own output on failure. */
export function npm(args, { scratch, cwd }) {
  const bundled = join(
    dirname(process.execPath),
    "..",
    "lib",
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  );
  const [command, prefix] = existsSync(bundled) ? [process.execPath, [bundled]] : ["npm", []];
  const options = [
    `--cache=${join(scratch, "npm-cache")}`,
    `--logs-dir=${join(scratch, "npm-logs")}`,
  ];
  try {
    return execFileSync(command, [...prefix, ...args, ...options], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Error(`npm ${args.join(" ")} failed:\n${error.stdout ?? ""}${error.stderr ?? ""}`);
  }
}

/** Runs the repository's own TypeScript compiler (the `tsc` that `pnpm check` runs) with this Node,
 * so neither PATH nor the package-manager shim decides which compiler or Node runs it. */
export function tsc(args, options = { stdio: "inherit" }) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const compiler = join(root, "node_modules", "@typescript", "native", "bin", "tsc");
  return execFileSync(process.execPath, [compiler, ...args], options);
}
