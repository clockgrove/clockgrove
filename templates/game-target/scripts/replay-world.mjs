import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { launchBrowser } from "./browser.mjs";

const dist = path.join(process.cwd(), "web");
const screenshots = path.join(process.cwd(), "replay-screenshots");
const server = createServer(async (request, response) => {
  try {
    const name = new URL(/** @type {string} */ (request.url), "http://localhost").pathname;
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
await /** @type {Promise<void>} */ (
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  })
);
const address = /** @type {import("node:net").AddressInfo} */ (server.address());
const url = `http://127.0.0.1:${address.port}/`;
if (process.argv.includes("--serve")) {
  console.log(url);
} else {
  await replay();
}

async function replay() {
  let browser;
  let page;
  // Names where a failure happened: a real 1-based scenario step, or the stage around the steps.
  let stage = { label: "while loading the world", file: "failed-load.png" };
  try {
    await mkdir(screenshots, { recursive: true });
    browser = await launchBrowser(screenshots);
    page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const reportPageErrors = () => {
      if (errors.length) throw new Error(errors.join("\n"));
    };
    await page.goto(url);
    await page.waitForFunction(() => Boolean(window.gameTarget));
    reportPageErrors();
    const steps = await page.evaluate(() => window.gameTarget.pack.scenario.steps.length);
    for (let step = 1; step <= steps; step++) {
      stage = { label: `at step ${step}`, file: `failed-step-${step}.png` };
      await page.evaluate(async (index) => {
        const game = window.gameTarget;
        await game.session.step(game.pack.scenario.steps[index]);
      }, step - 1);
      reportPageErrors();
      await page.screenshot({
        path: path.join(screenshots, `quest-${String(step).padStart(3, "0")}.png`),
      });
    }
    // Assertions and refused commands surface only here, once every step has run.
    stage = { label: "after the last step (finish)", file: "failed-finish.png" };
    await page.evaluate(() => window.gameTarget.session.finish());
    reportPageErrors();
    console.log(`Quest replay passed: ${steps} steps; screenshots ${screenshots}`);
  } catch (error) {
    const screenshot = path.join(screenshots, stage.file);
    const captured = page
      ? await page.screenshot({ path: screenshot }).then(
          () => true,
          () => false,
        )
      : false;
    throw new Error(
      `Quest replay failed ${stage.label}; ${captured ? `screenshot ${screenshot}` : "no screenshot was captured"}: ${error.message}`,
      { cause: error },
    );
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
}
