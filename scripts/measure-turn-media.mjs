// Linux. Time the incremental worldTurn path against the production image contents.
import "../packages/client/conformance/typescript-hooks.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answer, files, ink } from "../apps/media-factory/test/fixture.mjs";
import { stageMediaImage } from "./ci/media-image-context.mjs";
import { writeSourceLists } from "./source-lists.mjs";

writeSourceLists();

const { previewWind } = await import("../apps/media-factory/src/radio/set.ts");
const { containerFactory, mediaSlot } = await import("../apps/runtime/src/media-container.ts");
const { worldTurn } = await import("../apps/runtime/src/world-media.ts");

const sounds = Object.fromEntries(
  ["dark", "daylight", "illuminated"].map((light) => ["light." + light, "place.wav"]),
);
const art = JSON.stringify({
  look: { ...ink, sounds },
  files: { ...files, "place.wav": Buffer.from(previewWind(10)).toString("base64") },
});
const digest = createHash("sha256").update(art).digest("hex");
const dir = await mkdtemp(join(tmpdir(), "turn-media-"));
try {
  await stageMediaImage(dir);
  await writeFile(join(dir, "art.json"), art);
  const cpu = (await readFile("/proc/self/status", "utf8")).match(/Cpus_allowed_list:\s*(\d+)/)[1];
  const host = spawn(
    "taskset",
    [
      "-c",
      cpu,
      process.execPath,
      "--input-type=module",
      "-e",
      `
 import {mediaContainer} from "./container.mjs";
 const server=mediaContainer().listen(0,"127.0.0.1",()=>process.send(server.address().port));
 `,
    ],
    { cwd: join(dir, "runtime"), detached: true, stdio: ["ignore", "inherit", "inherit", "ipc"] },
  );
  const group = (signal) => process.kill(-host.pid, signal);
  let throttle;
  try {
    const [port] = await once(host, "message");
    // One pinned logical CPU, alternating run and stop for the whole process group.
    let stopped = false;
    throttle = setInterval(() => group((stopped = !stopped) ? "SIGSTOP" : "SIGCONT"), 50);
    let reads = 0;
    const jobs = [];
    const container = {
      running: false,
      start() {
        this.running = true;
      },
      async setInactivityTimeout() {},
      getTcpPort: () => ({
        async fetch(url, init) {
          const start = performance.now();
          const response = await fetch(
            url.replace("http://factory", "http://127.0.0.1:" + port),
            init,
          );
          if (init.method === "POST") jobs.push([url, Math.round(performance.now() - start)]);
          return response;
        },
      }),
    };
    const store = () => ({ async shipped() {} });
    const slot = {
      fetch: mediaSlot({ container }, undefined, store, {
        async get() {
          reads++;
          return { arrayBuffer: async () => (await readFile(join(dir, "art.json"))).buffer };
        },
      }),
    };
    const factory = {
      ...containerFactory(() => slot),
      settings: { look: { sounds: true }, digest },
      store,
    };
    const allowed = ["picture", "ambient_sound"];
    const turn = {
      scope: { tenantId: "t", worldId: "w", timelineId: "l", spaceId: "s" },
      holder: "player",
      grant: async () => ({ allowed, granted: allowed }),
      presents: "both",
    };
    const times = [];
    for (const n of [0, 1, 2, 3, 4, 5, 5]) {
      jobs.length = 0;
      const start = performance.now();
      const { content } = await worldTurn(
        factory,
        {
          ...turn,
          answer: {
            ...answer,
            turn: n,
            people: [
              {
                id: "guest-8",
                kind: "visitor",
                name: ["Kay", "Ada", "Lin", "Dan", "Jo", "Bea"][n],
              },
            ],
            look: { ...answer.look, name: n === 5 ? "Chart gallery" : "Lighthouse hall" },
          },
        },
        "both",
      );
      const ms = Math.round(performance.now() - start);
      console.log({ n, ms, reads, jobs });
      assert.deepEqual(
        content.filter((x) => x.type !== "text").map((x) => x.type),
        ["image", "audio"],
        JSON.stringify(content.filter((x) => x.type === "text")),
      );
      if (n && times.length < 5) {
        assert.equal(jobs.length, 2);
        times.push(ms);
      }
    }
    console.log("fresh median ms", times.sort((a, b) => a - b)[2]);
  } finally {
    clearInterval(throttle);
    group("SIGKILL");
    await once(host, "exit");
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
