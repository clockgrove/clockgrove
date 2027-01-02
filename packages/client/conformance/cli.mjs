// Runs the client conformance suite against any adapter process (README.md):
//   node packages/client/conformance/cli.mjs [--only name,name] -- <adapter command...>
// Prints one line per scenario and exits 1 if any failed.
import "./typescript-hooks.mjs";

await import("./main.ts");
