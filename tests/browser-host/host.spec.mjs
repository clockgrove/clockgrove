import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, test } from "playwright/test";
import { root } from "../../scripts/browser-host/build.mjs";
import { frozenFixtures } from "../../scripts/browser-host/fixtures.ts";

const fixtures = await frozenFixtures();
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
let server;
let origin;
const records = [];
test.beforeAll(async () => {
  server = createServer(async (request, response) => {
    const file =
      request.url === "/host.mjs"
        ? "dist/browser-host/host.mjs"
        : request.url === "/driver.mjs"
          ? "tests/browser-host/driver.mjs"
          : null;
    if (!file) {
      response.end("<!doctype html><title>Host qualification</title>");
      return;
    }
    try {
      response.setHeader("Content-Type", "text/javascript");
      response.end(await readFile(join(root, file)));
    } catch {
      response.statusCode = 500;
      response.end("module unavailable");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.afterAll(async ({ browserName: _browserName }, info) => {
  await new Promise((resolve) => server?.close(resolve));
  const directory = join(root, ".qualification/browser-host");
  await mkdir(directory, { recursive: true });
  const file = join(directory, `${info.project.name}.json`);
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: set by playwright.config.mjs, outside Turbo tasks
  const run = process.env.BROWSER_HOST_RUN;
  if (!run) throw new Error("BROWSER_HOST_RUN is unset; run through playwright.config.mjs");
  // Playwright replaces a worker after a failure; this run's earlier workers' records stay.
  let earlier = [];
  try {
    const previous = JSON.parse(await readFile(file, "utf8"));
    if (previous.run === run) earlier = previous.records;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const report = {
    commit,
    run,
    browser: info.project.name,
    size: JSON.parse(await readFile(join(root, "dist/browser-host/size.json"), "utf8")),
    records: [...earlier, ...records],
  };
  await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
});
for (const fixture of fixtures) {
  test(`${fixture.id}: frozen hashes and conformance goldens command by command`, async ({
    page,
  }, info) => {
    await page.goto(origin);
    const runs = await page.evaluate(
      async ({ fixture, browser }) => {
        const { qualify } = await import("/driver.mjs");
        return qualify(fixture, browser);
      },
      { fixture, browser: info.project.name },
    );
    records.push({ scenario: fixture.id, runs });
  });
}
test("fixture world: warm frame ticks fit a frame; cold, six-hour ticks and month are recorded", async ({
  page,
}, info) => {
  const fixture = fixtures.find((entry) => entry.id.startsWith("worlds/fixture/reference/"));
  expect(fixture, "frozen fixture world").toBeDefined();
  await page.goto(origin);
  const measurement = await page.evaluate(
    async ({ fixture, browser }) => {
      const { timing } = await import("/driver.mjs");
      return timing(fixture, browser);
    },
    { fixture, browser: info.project.name },
  );
  records.push({ timing: measurement });
  expect(
    measurement.warmFrameTickMedianMs,
    `${info.project.name}: warm frame-step tick median exceeded ${measurement.tickFrameBudgetMs} ms frame budget`,
  ).toBeLessThanOrEqual(measurement.tickFrameBudgetMs);
});
