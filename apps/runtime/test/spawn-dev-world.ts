import { spawn } from "node:child_process";
import { resolve } from "node:path";

/** The journey alone holds the writing end of stdin, even if it dies before its finally runs. */
export function spawnDevWorld(
  temporary: string,
  args: string[],
  workerScript = process.env.CLOCKGROVE_TEST_LOCAL_WORKER,
) {
  return spawn(process.execPath, ["scripts/dev-world.mjs", "--ephemeral", "--port", "0", ...args], {
    cwd: resolve(import.meta.dirname, "../../.."),
    stdio: "pipe",
    env: {
      ...process.env,
      TMPDIR: temporary,
      CLOCKGROVE_TEST_LOCAL_WORKER: workerScript,
      CLOCKGROVE_TEST_STOP_ON_EOF: "1",
    },
  });
}
