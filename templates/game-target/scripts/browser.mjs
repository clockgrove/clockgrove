import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

export async function launchBrowser(output) {
  let executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (!executablePath) {
    const cache =
      process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(homedir(), ".cache/ms-playwright");
    const installed = await readdir(cache).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const newest = (prefix) =>
      installed
        .filter((entry) => new RegExp(`^${prefix}-\\d+$`, "u").test(entry))
        .sort((a, b) => Number(b.split("-").at(-1)) - Number(a.split("-").at(-1)))[0];
    const headless = newest("chromium_headless_shell");
    const full = newest("chromium");
    executablePath = [
      ...(headless
        ? [path.join(cache, headless, "chrome-headless-shell-linux64/chrome-headless-shell")]
        : []),
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      ...(full ? [path.join(cache, full, "chrome-linux64/chrome")] : []),
    ].find(existsSync);
    if (!executablePath) throw new Error(`No installed Chromium under ${cache} or system paths`);
  }
  const browserConfig = path.join(output, "browser-config");
  await mkdir(browserConfig, { recursive: true });
  return chromium.launch({
    executablePath,
    headless: true,
    timeout: 30_000,
    env: { ...process.env, XDG_CONFIG_HOME: browserConfig },
  });
}
