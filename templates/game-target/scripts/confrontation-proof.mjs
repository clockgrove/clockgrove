import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { launchBrowser } from "./browser.mjs";
import { buildViews } from "./build-views.mjs";

const output = process.argv[2];
const browserStart = launchBrowser(output);
async function startPage() {
  const context = await (await browserStart).newContext();
  // A stuck step must fail inside the journey's 30 s and name its locator.
  context.setDefaultTimeout(15_000);
  return context.newPage();
}

async function loadViews() {
  const [overhead, sideOn] = await buildViews(output);
  const assets = new Map();
  await Promise.all(
    ["/", "/app.js", "/pack/artifact.json", "/pack/presentation.json", "/pack/map.json"].map(
      async (name) => {
        const type =
          name === "/"
            ? "text/html"
            : name.endsWith(".js")
              ? "text/javascript"
              : "application/json";
        const file = name === "/" ? "index.html" : name.slice(1);
        const first = await readFile(path.join(overhead, file));
        // buildViews copies the same app and HTML to both views. Only the packs differ.
        const second = name.startsWith("/pack/") ? await readFile(path.join(sideOn, file)) : first;
        assets.set(`/overhead${name}`, { type, bytes: first });
        assets.set(`/side-on${name}`, { type, bytes: second });
      },
    ),
  );
  return assets;
}

const [assets, browser, win, lose, side] = await Promise.all([
  loadViews(),
  browserStart,
  startPage(),
  startPage(),
  startPage(),
]).catch(async (error) => {
  await browserStart.then((started) => started.close()).catch(() => {});
  throw error;
});
const server = createServer((request, response) => {
  const asset = assets.get(request.url);
  if (!asset) return void response.writeHead(404).end();
  response.setHeader("content-type", asset.type);
  response.setHeader("cache-control", "private, immutable, max-age=30");
  response.end(asset.bytes);
});
try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function playOverhead(outcome, page) {
    const context = page.context();
    try {
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${origin}/overhead/`);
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
  await Promise.all([
    playOverhead("win", win),
    playOverhead("lose", lose),
    playSideOn(origin, side),
  ]);
} finally {
  server.closeAllConnections();
  await Promise.all([browser.close(), new Promise((resolve) => server.close(resolve))]);
}

async function playSideOn(origin, page) {
  const context = page.context();
  try {
    await page.goto(`${origin}/side-on/`);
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
}
