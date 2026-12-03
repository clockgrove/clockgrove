// Runs the client conformance suite against any adapter process (README.md):
//   node packages/client/conformance/cli.mjs [--only name,name] -- <adapter command...>
// Prints one line per scenario and exits 1 if any failed.
import "./typescript-hooks.mjs";

const { runConformance, conformanceSuite } = await import("./run.ts");
const { stdioAdapter } = await import("./stdio.ts");

const argv = process.argv.slice(2);
const separator = argv.indexOf("--");
const options = separator < 0 ? argv : argv.slice(0, separator);
const [command, ...args] = separator < 0 ? [] : argv.slice(separator + 1);
const onlyAt = options.indexOf("--only");
const only = onlyAt < 0 ? undefined : (options[onlyAt + 1] ?? "").split(",");
if (!command) {
  console.error("usage: node cli.mjs [--only name,name] -- <adapter command...>");
  process.exit(2);
}
const scenarios = conformanceSuite.scenarios.filter(({ name }) => !only || only.includes(name));
const unknown = only?.filter((name) => !scenarios.some((scenario) => scenario.name === name));
if (unknown?.length) {
  console.error(`unknown scenario: ${unknown.join(", ")}`);
  process.exit(2);
}
const outcomes = await runConformance(stdioAdapter(command, args), scenarios);
for (const { name, passed, failure } of outcomes)
  console.log(passed ? `pass ${name}` : `FAIL ${name}: ${failure}`);
const failed = outcomes.filter(({ passed }) => !passed).length;
console.log(`${outcomes.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
