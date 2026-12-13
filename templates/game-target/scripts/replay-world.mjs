import { mkdir, readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const dist = path.join(process.cwd(), "web");
const screenshots = path.join(process.cwd(), "replay-screenshots");
await mkdir(screenshots, { recursive: true });
const server = createServer(async (request, response) => {
  try {
    const name = new URL(request.url, "http://localhost").pathname;
    const file = path.resolve(dist, `.${name === "/" ? "/index.html" : name}`);
    if (!file.startsWith(`${dist}${path.sep}`)) return void response.writeHead(403).end();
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
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
let browser;
let step = 0;
let page;
try {
  let executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (!executablePath) {
    const cache =
      process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(homedir(), ".cache/ms-playwright");
    let cached = [];
    try {
      cached = await readdir(cache);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const revisions = cached
      .filter((name) => /^chromium-\d+$/u.test(name))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    if (revisions.length) executablePath = path.join(cache, revisions[0], "chrome-linux64/chrome");
  }
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : { channel: "chrome" }),
    timeout: 30_000,
  });
  page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  page.setDefaultTimeout(30_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => Boolean(window.gameTarget));
  const steps = await page.evaluate(() => window.gameTarget.pack.scenario.steps.length);
  for (step = 1; step <= steps; step++) {
    await page.evaluate(async (index) => {
      const game = window.gameTarget;
      await game.session.step(game.pack.scenario.steps[index]);
    }, step - 1);
    await page.screenshot({
      path: path.join(screenshots, `quest-${String(step).padStart(3, "0")}.png`),
    });
  }
  await page.evaluate(() => window.gameTarget.session.finish());
  if (errors.length) throw new Error(errors.join("\n"));
  console.log(`Quest replay passed: ${steps} steps; screenshots ${screenshots}`);
} catch (error) {
  const screenshot = path.join(screenshots, `failed-step-${step}.png`);
  if (page) await page.screenshot({ path: screenshot }).catch(() => {});
  throw new Error(
    `Quest replay failed at step ${step}; screenshot ${screenshot}: ${error.message}`,
    { cause: error },
  );
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
