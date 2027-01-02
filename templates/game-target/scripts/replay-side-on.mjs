import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { launchBrowser } from "./browser.mjs";
import { fixture } from "./fixture.mjs";

const output = process.argv[2];
if (!output) throw new Error("Provide an evidence output directory");
await mkdir(output, { recursive: true });
const files = await fixture(output, true);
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
  browser = await launchBrowser(output);
  const page = await browser.newPage();
  page.setDefaultTimeout(30_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.drawnLabels = new Map();
    const original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
      window.drawnLabels.set(text, [x, y]);
      return original.call(this, text, x, y, ...rest);
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => Boolean(window.gameTarget));
  const initial = await page.evaluate(() => {
    const { pack } = window.gameTarget;
    const canvas = document.querySelector("canvas");
    const context = canvas.getContext("2d");
    const scale = (canvas.width - 80) / pack.layout.view.size[0];
    // Exact collider-colour pixels in a window around each collidered object's ground marker.
    const colliderPixels = pack.layout.objects
      .filter((entry) => entry.collider)
      .map((entry) => {
        const x = Math.round(40 + entry.at[0] * scale);
        const y = canvas.height - 80;
        const { data } = context.getImageData(x - 14, y - 22, 28, 26);
        let count = 0;
        for (let index = 0; index < data.length; index += 4)
          if (data[index] === 212 && data[index + 1] === 103 && data[index + 2] === 66) count++;
        return count;
      });
    const entities = window.gameTarget.session.current().entities;
    // A prop's feet: the centre column of its marker, two pixels above the ground line.
    const feet = pack.layout.objects.map((entry) => [
      ...context.getImageData(Math.round(40 + entry.at[0] * scale), canvas.height - 82, 1, 1).data,
    ]);
    return {
      camera: pack.layout.view.camera,
      // Where the session holds each actor and prop, not where the layout asked for it.
      positions: [...pack.layout.actors, ...pack.layout.objects].map(
        (entry) => entities.find((entity) => entity.objectId === entry.id)?.pose.coordinates,
      ),
      ground: [...context.getImageData(800, 559, 1, 2).data],
      background: [...context.getImageData(800, 500, 1, 1).data],
      feet,
      player: [...context.getImageData(40, 555, 1, 1).data],
      resident: [...context.getImageData(33, 555, 1, 1).data],
      labels: [
        window.drawnLabels.get("player: beacon.visitor"),
        window.drawnLabels.get("actor: beacon.master"),
      ],
      colliderPixels,
    };
  });
  assert.equal(initial.camera, "side-on");
  assert.deepEqual(initial.positions, [
    ["0", "0"],
    ["0", "0"],
    ["300", "0"],
    ["100", "0"],
    ["200", "0"],
  ]);
  // Row 559 is background (#e6e8e5); the ground line (#69746d) fills row 560.
  assert.deepEqual(initial.background, [230, 232, 229, 255]);
  assert.deepEqual(initial.ground, [230, 232, 229, 255, 105, 116, 109, 255]);
  // Each prop stands on the line in the prop colour (#68776a).
  assert.deepEqual(initial.feet, [
    [104, 119, 106, 255],
    [104, 119, 106, 255],
    [104, 119, 106, 255],
  ]);
  // The resident shares the player's origin: the player is drawn on top, the resident as a wider
  // band around it, and their labels stack instead of overlapping.
  assert.deepEqual(initial.player, [32, 95, 158, 255]);
  assert.deepEqual(initial.resident, [115, 82, 138, 255]);
  assert.equal(initial.labels[0][0], initial.labels[1][0]);
  assert.ok(initial.labels[0][1] - initial.labels[1][1] >= 12);
  // Each one-unit collider shows as an outline of at least 16 px around its marker (#1015).
  assert.equal(initial.colliderPixels.length, 3);
  for (const count of initial.colliderPixels) assert.ok(count >= 40, `collider pixels ${count}`);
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
  // After moving, the player (#205f9e) stands on the line at its new x, and its origin shows the
  // resident (#73528a) alone.
  assert.deepEqual(
    await page.evaluate(() => {
      const canvas = document.querySelector("canvas");
      const context = canvas.getContext("2d");
      const scale = (canvas.width - 80) / window.gameTarget.pack.layout.view.size[0];
      const pixel = (x) => [...context.getImageData(x, canvas.height - 82, 1, 1).data];
      return [pixel(Math.round(40 + 10 * scale)), pixel(40)];
    }),
    [
      [32, 95, 158, 255],
      [115, 82, 138, 255],
    ],
  );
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
