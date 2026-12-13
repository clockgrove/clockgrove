import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const assetgrove = path.dirname(require.resolve("@clockgrove/assetgrove/package.json"));
const { run } = await import(pathToFileURL(path.join(assetgrove, "dist/cli/main.js")));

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
  return run(process.argv.slice(3), {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  });
}

try {
  process.exitCode = await initialize();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
