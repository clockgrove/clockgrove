import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { fixture } from "./fixture.mjs";

const output = process.argv[2];
if (!output) throw new Error("Provide an evidence output directory");
await mkdir(output, { recursive: true });
const files = fixture(output, true);
const dist = path.join(output, "web");
execFileSync(
  process.execPath,
  [
    path.join(import.meta.dirname, "build.mjs"),
    "--test",
    "--pack",
    files.pack,
    "--artifact",
    files.artifact,
    "--out",
    dist,
  ],
  { timeout: 30_000, stdio: "pipe" },
);
const server = createServer(async (request, response) => {
  try {
    const name = new URL(request.url, "http://localhost").pathname;
    const file = path.resolve(dist, `.${name === "/" ? "/index.html" : name}`);
    if (!file.startsWith(`${dist}/`)) return void response.writeHead(403).end();
    response.setHeader(
      "content-type",
      file.endsWith(".js")
        ? "text/javascript"
        : file.endsWith(".json")
          ? "application/json"
          : "text/html",
    );
    response.end(await readFile(file));
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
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
    const chrome = newest("chromium");
    executablePath = headless
      ? path.join(cache, headless, "chrome-headless-shell-linux64/chrome-headless-shell")
      : (["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(
          existsSync,
        ) ?? (chrome ? path.join(cache, chrome, "chrome-linux64/chrome") : undefined));
    if (!executablePath) throw new Error(`No installed Chromium under ${cache} or system paths`);
  }
  const browserConfig = path.join(output, "browser-config");
  await mkdir(browserConfig, { recursive: true });
  browser = await chromium.launch({
    executablePath,
    headless: true,
    timeout: 30_000,
    env: { ...process.env, XDG_CONFIG_HOME: browserConfig },
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(30_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => Boolean(window.gameTarget));
  const initial = await page.evaluate(() => {
    const { pack } = window.gameTarget;
    const context = document.querySelector("canvas").getContext("2d");
    return {
      camera: pack.layout.view.camera,
      positions: [...pack.layout.actors, ...pack.layout.objects].map((entry) => entry.at),
      ground: [...context.getImageData(800, 559, 1, 1).data],
      background: [...context.getImageData(800, 500, 1, 1).data],
      player: [...context.getImageData(40, 555, 1, 1).data],
    };
  });
  assert.equal(initial.camera, "side-on");
  assert.deepEqual(initial.positions, [
    [0, 0],
    [0, 0],
    [300, 0],
    [100, 0],
    [200, 0],
  ]);
  assert.notDeepEqual(initial.ground, initial.background);
  assert.deepEqual(initial.player, [115, 82, 138, 255]); // The resident shares the player's origin and is drawn last.
  const position = () =>
    page.evaluate(
      () =>
        window.gameTarget.session
          .current()
          .entities.find((entry) => entry.objectId === "brief.player").pose.coordinates,
    );
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(
    () =>
      window.gameTarget.session
        .current()
        .entities.find((entry) => entry.objectId === "brief.player").pose.coordinates[0] === "10",
  );
  assert.deepEqual(await position(), ["10", "0"]);
  await page.keyboard.press("ArrowUp");
  assert.deepEqual(await position(), ["10", "0"]);
  assert.equal(
    await page.evaluate(async () => {
      try {
        await window.gameTarget.session.move([10n, 1n]);
        return false;
      } catch {
        return true;
      }
    }),
    true,
  );
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () => window.gameTarget.session.interaction?.id === "brief.landmark-2",
  );
  assert.equal(
    await page.evaluate(() => window.gameTarget.session.commands.at(-1).actor),
    "brief.landmark-2",
  );
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(
    () =>
      window.gameTarget.session
        .current()
        .entities.find((entry) => entry.objectId === "brief.player").pose.coordinates[0] === "20",
  );
  await page.keyboard.press("ArrowLeft");
  await page.waitForFunction(
    () =>
      window.gameTarget.session
        .current()
        .entities.find((entry) => entry.objectId === "brief.player").pose.coordinates[0] === "10",
  );
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.gameTarget.session.interaction?.id === "brief.actor-1");
  assert.deepEqual(await position(), ["10", "0"]);
  assert.equal(await page.evaluate(() => window.gameTarget.session.facing), -1);
  await page.screenshot({ path: path.join(output, "side-on.png") });
  assert.deepEqual(errors, []);
  console.log(
    "Side-on browser fixture passed: ground, left/right movement, props and resident interaction",
  );
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}
