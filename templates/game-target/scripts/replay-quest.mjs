import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { fixture, fixtureCues } from "./fixture.mjs";

const args = process.argv.slice(2);
const option = (key) => {
  const index = args.indexOf(key);
  return index < 0 ? undefined : args[index + 1];
};
const output = path.resolve(
  option("--out") ??
    (await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "game-target-replay-"))),
);
await mkdir(output, { recursive: true });
const files = option("--pack")
  ? { pack: option("--pack"), artifact: option("--artifact") }
  : fixture(output);
if (!files.artifact) throw new Error("--pack requires --artifact");
if (!option("--pack")) await fixtureCues(files.pack);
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
  { timeout: 30_000, stdio: "inherit" },
);
const server = createServer(async (request, response) => {
  try {
    const name = new URL(request.url, "http://localhost").pathname;
    const file = path.resolve(dist, `.${name === "/" ? "/index.html" : name}`);
    if (!file.startsWith(`${dist}/`)) {
      response.writeHead(403).end();
      return;
    }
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
    const installed = (await readdir(cache))
      .filter((entry) => /^chromium-\d+$/u.test(entry))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    if (!installed[0])
      throw new Error(`No installed Chromium under ${cache}; do not download in the stage`);
    executablePath = path.join(cache, installed[0], "chrome-linux64/chrome");
  }
  browser = await chromium.launch({ headless: true, executablePath, timeout: 30_000 });
  const page = await browser.newPage({
    viewport: { width: 1100, height: 900 },
    acceptDownloads: true,
  });
  page.setDefaultTimeout(30_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.drawnLabels = [];
    const original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      window.drawnLabels.push(text);
      return original.call(this, text, ...args);
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => Boolean(window.gameTarget));
  const steps = await page.evaluate(() => window.gameTarget.pack.scenario.steps.length);
  let observedCue = false;
  for (let index = 0; index < steps; index++) {
    await page.evaluate(async (index) => {
      const game = window.gameTarget;
      await game.session.step(game.pack.scenario.steps[index]);
    }, index);
    if ((await page.locator("#captions").textContent()) === "Arrived at the lamp") {
      if (!option("--pack"))
        assert.equal(
          await page.locator("#captions").getAttribute("data-sound-cue-ids"),
          "fixture.arrival",
        );
      observedCue = true;
    }
    await page.screenshot({
      path: path.join(output, `quest-${String(index + 1).padStart(3, "0")}.png`),
    });
  }
  const state = await page.evaluate(() => {
    const game = window.gameTarget,
      scene = game.session.current();
    return {
      tick: String(scene.simulationTime),
      player: scene.entities.find((entity) => entity.objectId === game.pack.layout.actors[0].id)
        .pose.coordinates,
      places: game.pack.layout.places.length,
      objects: game.pack.layout.objects.length,
      colliders: game.pack.layout.objects.filter((entry) => entry.collider).length,
      actors: game.pack.layout.actors.length,
    };
  });
  if (!option("--pack")) {
    assert.deepEqual(state, {
      tick: "60009",
      player: ["300", "100"],
      places: 3,
      objects: 3,
      colliders: 3,
      actors: 2,
    });
  }
  const draw = await page.evaluate(() => {
    const context = document.querySelector("canvas").getContext("2d");
    return {
      labels: window.drawnLabels,
      border: [...context.getImageData(40, 40, 1, 1).data],
      background: [...context.getImageData(900, 600, 1, 1).data],
    };
  });
  if (!option("--pack")) {
    assert.ok(draw.labels.includes("player: beacon.visitor"));
    assert.ok(draw.labels.includes("actor: beacon.master"));
    assert.ok(draw.labels.includes("place: beacon.lamp"));
    assert.ok(draw.labels.includes("object: beacon.cistern"));
  }
  assert.notDeepEqual(draw.border, draw.background);
  const downloadPromise = page.waitForEvent("download");
  await page.keyboard.press("f");
  assert.equal(await page.evaluate(() => window.gameTarget.session.paused), true);
  const blocked = await page.evaluate(async () => {
    try {
      await window.gameTarget.session.move([0n, 0n]);
      return false;
    } catch {
      return true;
    }
  });
  assert.equal(blocked, true);
  await page.locator("textarea").fill("Lamp arrival needs a clearer sign");
  await page.locator("button").click();
  const download = await downloadPromise;
  const feedbackPath = path.join(output, "world-feedback.json");
  await download.saveAs(feedbackPath);
  const text = await readFile(feedbackPath, "utf8");
  const record = JSON.parse(text);
  assert.equal(record.format, "world-feedback/1");
  assert.equal(record.note, "Lamp arrival needs a clearer sign");
  assert.deepEqual(record.position, state.player);
  assert.equal(record.tick, state.tick);
  assert.equal(record.commands.length, steps);
  if (!option("--pack"))
    assert.deepEqual(record.nearest, { id: "brief.actor-1", label: "beacon.master" });
  assert.equal(record.screenshot.mimeType, "image/png");
  assert.equal(
    Buffer.from(record.screenshot.base64, "base64").subarray(0, 8).toString("hex"),
    "89504e470d0a1a0a",
  );
  const replay = await page.evaluate(async (text) => {
    const game = window.gameTarget;
    return game.replay(game.readFeedback(new TextEncoder().encode(text)));
  }, text);
  assert.deepEqual(replay, { tick: state.tick, position: state.player });
  if (!option("--pack")) assert.equal(observedCue, true);
  const run = await page.evaluate(async () => {
    const value = await window.gameTarget.session.finish();
    return {
      eventCounts: value.eventCounts,
      commands: value.commands.map((command) => command.outcome),
      answers: value.answers,
    };
  });
  if (!option("--pack")) {
    assert.equal(run.eventCounts["movement.completed"], 9);
    assert.equal(run.answers[0].answer, "The keeper needs food, water or shelter from rain.");
  }
  await page.reload();
  await page.waitForFunction(() => Boolean(window.gameTarget));
  const inputDestination = await page.evaluate(() => {
    const game = window.gameTarget;
    const player = game.session
      .current()
      .entities.find((entry) => entry.objectId === game.pack.layout.actors[0].id);
    return String(BigInt(player.pose.coordinates[0]) + 10n);
  });
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction((expected) => {
    const game = window.gameTarget;
    return (
      game.session
        .current()
        .entities.find((entry) => entry.objectId === game.pack.layout.actors[0].id).pose
        .coordinates[0] === expected
    );
  }, inputDestination);
  assert.deepEqual(errors, []);
  await writeFile(
    path.join(output, "result.json"),
    JSON.stringify({ status: "passed", steps, state, replay }, null, 2),
  );
  console.log(
    `Quest replay passed: ${steps} steps, feedback replay ${state.tick}; artifacts ${output}`,
  );
} finally {
  await browser?.close();
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}
