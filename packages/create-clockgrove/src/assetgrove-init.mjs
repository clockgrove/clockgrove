import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const assetgrove = path.dirname(require.resolve("@clockgrove/assetgrove/package.json"));
const { run, createRunContext, initCommand, parseCommandLine, runCommand, resultDocument } =
  await import(pathToFileURL(path.join(assetgrove, "dist/cli/main.js")).href);

async function initialize() {
  let doctorOutput = "";
  const exitCode = await run(["doctor", "--target", process.argv[2], "--offline", "--json"], {
    stdin: process.stdin,
    stderr: process.stderr,
    stdout: {
      write: (chunk) => {
        doctorOutput += chunk;
        return true;
      },
    },
  });
  if (exitCode !== 0) {
    process.stdout.write(doctorOutput);
    return exitCode;
  }
  if (!JSON.parse(doctorOutput).ready.now)
    throw new Error("Assetgrove prerequisites block initialization");
  const { args } = parseCommandLine(initCommand, process.argv.slice(4));
  const context = await createRunContext({
    cwd: process.argv[2],
    target: process.argv[2],
    tolerantPacks: true,
    log: (message) => console.error(message),
    packLog: (message) => console.error(message),
  });
  const outcome = await runCommand(initCommand, args, context);
  process.stdout.write(`${JSON.stringify(resultDocument("init", outcome))}\n`);
  return outcome.exitCode;
}

try {
  process.exitCode = await initialize();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
