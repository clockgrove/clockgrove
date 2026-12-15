import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { launchBrowser } from "./browser.mjs";
import { fixture } from "./fixture.mjs";

const output = process.argv[2];
const t0 = performance.now();
const mark = (what) => process.stderr.write(`[proof-timing] ${((performance.now() - t0) / 1000).toFixed(2)}s ${what}\n`);
const buildFixture = async (directory, sideOn = false) => {
  const files = await fixture(directory, sideOn);
  const web = path.join(directory, "web");
  await promisify(execFile)(
    process.execPath,
    [
      path.join(import.meta.dirname, "build.mjs"),
      "--test",
      "--pack",
      files.pack,
      "--artifact",
      files.artifact,
      "--out",
      web,
    ],
    { timeout: 30_000 },
  );
  return web;
};
const sideOn = path.join(output, "side-on");
await mkdir(sideOn);
// A runner's first Chromium start reads the browser from a cold disk for seconds; both fixture builds
// overlap it instead of running before and after it.
const browserStart = launchBrowser(output).then((b) => (mark("browser launched"), b));
const builds = Promise.all([buildFixture(output), buildFixture(sideOn, true)]).then((w) => (mark("fixtures built"), w));
const [[overheadWeb, sideOnWeb]] = await Promise.all([builds, browserStart]).catch(
  async (error) => {
    await browserStart.then((started) => started.close()).catch(() => {});
    throw error;
  },
);
let dist = overheadWeb;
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
const browser = await browserStart;
try {
  for (const outcome of ["win", "lose"]) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(30_000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      const ready = () => page.waitForFunction(() => Boolean(window.gameTarget));
      await ready();
      await page.getByRole("button", { name: "Meet resident", exact: true }).click();
      await page.waitForFunction(() => window.gameTarget.session.commands.length === 4);
      const positions = () =>
        page.evaluate(() =>
          window.gameTarget.session
            .current()
            .entities.filter((entry) => ["brief.player", "brief.actor-1"].includes(entry.objectId))
            .sort((a, b) => a.objectId.localeCompare(b.objectId))
            .map((entry) => entry.pose.coordinates),
        );
      assert.deepEqual(await positions(), [
        ["300", "100"],
        ["300", "100"],
      ]);
      await page.getByRole("button", { name: "Interact", exact: true }).click();
      await page.getByText(/The keeper glances toward the rain/).waitFor();
      if (outcome === "win") {
        await page.getByRole("button", { name: "Wait", exact: true }).click();
        await page.getByText(/An opening/).waitFor();
        await page.reload();
        await ready();
        await page.getByText(/An opening/).waitFor();
      }
      let stale;
      if (outcome === "lose") {
        stale = await context.newPage();
        await stale.goto(page.url());
        await stale.waitForFunction(() => Boolean(window.gameTarget));
        await page.evaluate(() => {
          window.restoreStorage = Storage.prototype.setItem;
          Storage.prototype.setItem = () => {
            throw new DOMException("Storage full", "QuotaExceededError");
          };
        });
        await page.getByRole("button", { name: "Act", exact: true }).click();
        await page.locator("#status").filter({ hasText: "Storage full" }).waitFor();
        assert.equal(
          await page.evaluate(() => window.gameTarget.session.confrontations[0].phase),
          "tell",
        );
        await page.getByRole("button", { name: "Act", exact: true }).waitFor();
        await page.evaluate(() => {
          Storage.prototype.setItem = window.restoreStorage;
        });
      }
      await page.getByRole("button", { name: "Act", exact: true }).click();
      await page.getByText(outcome === "win" ? /You won/ : /You lost/).waitFor();
      const expected =
        outcome === "win"
          ? [
              ["200", "100"],
              ["300", "100"],
            ]
          : [
              ["300", "100"],
              ["100", "100"],
            ];
      assert.deepEqual(await positions(), expected);
      if (stale) {
        await stale.getByRole("button", { name: "Wait", exact: true }).click();
        await stale.locator("#status").filter({ hasText: "changed in another session" }).waitFor();
        const saved = await page.evaluate(() => localStorage.getItem("clockgrove.local-session"));
        // Require a fresh refusal from the awaited reset, not the preceding Wait action.
        await stale.locator("#status").evaluate((status) => {
          status.textContent = "";
        });
        await stale.getByRole("button", { name: "Start a new world", exact: true }).click();
        await stale.locator("#status").filter({ hasText: "changed in another session" }).waitFor();
        assert.equal(
          await stale.evaluate(() => localStorage.getItem("clockgrove.local-session")),
          saved,
        );
        assert.equal(
          await stale.evaluate(() => window.gameTarget.session.confrontations[0].phase),
          "tell",
        );
        await stale.close();
      }
      await page.reload();
      await ready();
      await page.getByText(outcome === "win" ? /You won/ : /You lost/).waitFor();
      assert.deepEqual(await positions(), expected);
      assert.deepEqual(errors, []);
      if (outcome === "win") {
        await page.getByRole("button", { name: "Start a new world", exact: true }).click();
        await page.waitForFunction(
          () =>
            Boolean(window.gameTarget) &&
            window.gameTarget.session.confrontations[0].phase === "ready",
        );
        assert.equal(
          await page.evaluate(() => localStorage.getItem("clockgrove.local-session")),
          null,
        );
      }
    } finally {
      await context.close();
    }
  }
  dist = sideOnWeb;
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction(() => Boolean(window.gameTarget));
    const activate = async (name, key) => {
      const button = page.getByRole("button", { name, exact: true });
      await button.focus();
      assert.equal(
        await button.evaluate(
          (element, pressed) => {
            const event = new KeyboardEvent("keydown", {
              key: pressed,
              bubbles: true,
              cancelable: true,
            });
            element.dispatchEvent(event);
            return event.defaultPrevented;
          },
          key === "Space" ? " " : key,
        ),
        false,
        "focused buttons retain native keyboard activation",
      );
      await button.press(key);
    };
    await activate("Meet resident", "Enter");
    await page.waitForFunction(() => window.gameTarget.session.commands.length === 4);
    await activate("Interact", "Space");
    await page.getByText(/The keeper glances toward the rain/).waitFor();
    assert.equal(await page.getByRole("button", { name: "Meet resident", exact: true }).count(), 1);
    await activate("Wait", "Enter");
    await page.getByText(/An opening/).waitFor();
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() => window.gameTarget.session.commands.length === 8);
    assert.deepEqual(
      await page.evaluate(
        () =>
          window.gameTarget.session
            .current()
            .entities.find((entry) => entry.objectId === "brief.player").pose.coordinates,
      ),
      ["310", "0"],
    );
    assert.equal(await page.getByRole("button", { name: "Meet resident", exact: true }).count(), 1);
    await activate("Meet resident", "Space");
    await page.waitForFunction(() => window.gameTarget.session.commands.length === 10);
    assert.deepEqual(
      await page.evaluate(
        () =>
          window.gameTarget.session
            .current()
            .entities.find((entry) => entry.objectId === "brief.player").pose.coordinates,
      ),
      ["300", "0"],
    );
    assert.equal(
      await page.evaluate(() => window.gameTarget.session.confrontations[0].phase),
      "opening",
    );
    await activate("Act", "Space");
    await page.getByText(/You won/).waitFor();
  } finally {
    await context.close();
  }
} finally {
  await browser.close();
  mark("browser closed");
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
