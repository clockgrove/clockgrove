import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { expect, it, onTestFailed } from "vitest";
import { journeyThenShutdown, namedSteps } from "./journey-steps.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const steps = () => namedSteps(onTestFailed);
// Existing inputs for the launchers' refusals; each refusal exits before it starts a session.
const fixture = (file) => path.join(root, "worlds/fixture", file);

// #401: the Ctrl-C journey starts its own dev:world session (PostgreSQL, migrations, Vite) and a
// browser. On the ubuntu-26.04 runner the journey reaches 240 s: it passed under that limit on most
// runs and timed out at it on main push run 44160374795. 720 s is three times that runner figure.
// The runner's per-test log needs admin rights to read, so no finer runner figure was available.

// issue 1002: `pnpm dev:world` serves fixture-hall@1 at the URL it prints, the printed credential signs
// in there, and Ctrl-C removes the temporary database it created.
it("serves the living hall it prints and removes it on Ctrl-C", async () => {
  const at = steps();
  at.step = "refuse invalid arguments";
  const launcher = path.join(root, "scripts/dev-world.mjs");
  const args = [
    "--pack",
    fixture(""),
    "--shell",
    fixture("shell.json"),
    "--assets",
    fixture("assets/reviewed"),
  ];
  for (const invalid of [
    args.slice(0, 2),
    [...args, "--pack", fixture("")],
    [...args, "--unknown", "x"],
    ["--pack", fixture("missing"), ...args.slice(2)],
  ]) {
    const refused = spawnSync(process.execPath, [launcher, ...invalid], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(refused.status, refused.stderr).toBe(2);
    expect(refused.stderr).toContain("Usage:");
    expect(refused.stdout).toBe("");
  }
  at.step = "dev:world prints its URL and credential";
  const hall = spawn(process.execPath, ["scripts/dev-world.mjs"], {
    cwd: root,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const exited = new Promise((resolve) => hall.on("exit", (code) => resolve(code)));
  const printed = new Promise((resolve) => {
    const read = (chunk) => {
      output += chunk;
      const url = /Open: +(\S+)/u.exec(output)?.[1];
      const credential = /credential "([^"]+)"/u.exec(output)?.[1];
      if (url && credential) resolve({ url: new URL(url), credential });
    };
    hall.stdout.setEncoding("utf8").on("data", read);
    hall.stderr.setEncoding("utf8").on("data", read);
  });
  let browser;
  await journeyThenShutdown(
    at,
    async () => {
      const { url, credential } = await Promise.race([
        printed,
        exited.then((code) => Promise.reject(new Error(`dev:world exited ${code}\n${output}`))),
      ]);
      at.step = "world directory";
      const directory = await fetch(new URL("/v1/runtime/world-directory", url), {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ version: 1 }),
      }).then((response) => response.json());
      const [{ tenantId, worldId, timelineId, spaceId }] = directory.entries;
      expect([directory.entries.length, url.pathname, credential]).toEqual([
        1,
        `/worlds/${tenantId}/${worldId}/${timelineId}/${spaceId}`,
        "hall-observer",
      ]);
      at.step = "browser signs in and the scene arrives";
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage();
      // Issue 474: count audio contexts and record each looping source the shell starts.
      await page.addInitScript(() => {
        const audio = { contexts: 0, loops: [] };
        globalThis.__audio = audio;
        const Native = globalThis.AudioContext;
        globalThis.AudioContext = class extends Native {
          constructor(...options) {
            super(...options);
            audio.contexts += 1;
          }
        };
        const start = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function (...options) {
          if (this.loop)
            audio.loops.push([this.loopStart, this.loopEnd, this.buffer.duration > 2.5]);
          return start.apply(this, options);
        };
      });
      await page.goto(url.toString());
      // Issue 327: ordinary play asks no owner read.
      const ownerReads = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/v1/runtime/runtime-state")) ownerReads.push(request.url());
      });
      await page.getByLabel("Local session credential").fill(credential);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.getByText(/^Arrival: (text )?scene ready at revision /u).waitFor();
      expect(await page.getByText(/^Arrival: /u).textContent()).toBe(
        "Arrival: scene ready at revision 0.",
      );
      expect(ownerReads).toEqual([]);
      at.step = "audio waits for a gesture, loops the soundtrack and remembers mute";
      const mute = page.getByRole("button", { name: "Mute sound", exact: true });
      await mute.waitFor();
      expect(await page.evaluate(() => globalThis.__audio)).toEqual({ contexts: 0, loops: [] });
      await page.locator("#rw-arrival-status").click();
      // The fixture soundtrack (Ogg Opus, Chromium's pick) loops between frames 24000 and 120000 of 48 kHz.
      await expect
        .poll(() => page.evaluate(() => globalThis.__audio), { timeout: 60_000 })
        .toEqual({ contexts: 1, loops: [[0.5, 2.5, true]] });
      await mute.click();
      expect([
        await mute.getAttribute("aria-pressed"),
        await page.evaluate(() => localStorage.getItem("clockgrove.audio.muted")),
      ]).toEqual(["true", "1"]);
    },
    "Ctrl-C stops dev:world",
    async () => {
      await browser?.close();
      process.kill(-hall.pid, "SIGINT");
    },
  );
  const database = /creating directory (\S+)\/data/u.exec(output)?.[1];
  expect([await exited, typeof database, database && existsSync(database)]).toEqual([
    0,
    "string",
    false,
  ]);
}, 720_000);

it("refuses invalid capture-world arguments before it starts a run", () => {
  const launcher = path.join(root, "scripts/capture-world.mjs");
  const pack = fixture("reference");
  const args = [
    "--pack",
    pack,
    "--shell",
    fixture("shell.json"),
    "--assets",
    fixture("assets/reviewed"),
    "--out",
    path.join(tmpdir(), "clockgrove-refused-captures"),
  ];
  for (const invalid of [
    [],
    [...args, "--pack", pack],
    [...args, "--unknown", "x"],
    ["--pack", fixture("missing"), ...args.slice(2)],
  ]) {
    const refused = spawnSync(process.execPath, [launcher, ...invalid], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect([refused.status, refused.stdout], refused.stderr).toEqual([2, ""]);
    expect(refused.stderr).toContain("Usage:");
  }
}, 60_000);
