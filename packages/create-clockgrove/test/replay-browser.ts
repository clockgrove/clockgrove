import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll } from "vitest";
import { launchBrowser } from "../../../templates/game-target/scripts/browser.mjs";

// Imported only by the journeys whose scaffold runs the game-target quest replay (issue 1015).
// A runner's first Chromium start reads it from a cold disk. Do that here, so it does not count
// against a scaffold's time limit. The replay itself reports a browser that cannot start.
beforeAll(async () => {
  const scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "replay-browser-"));
  try {
    const browser = await launchBrowser(scratch);
    await browser.close();
  } catch (error) {
    console.warn(`Chromium did not start before the replay: ${(error as Error).message}`);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  // Longer than the launcher's own 30 s, so a browser that never starts is reported above.
}, 40_000);
