// test-tier: 1
// test-seconds: 15
// test-reason: Runs the private HTTP host and interrupts real render processes.
// test-claim: A pair overlaps, reuses only permitted player views, takes new art and survives a lost or stuck renderer.
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { expect, it } from "vitest";
import { containerFactory, mediaSlot } from "../../runtime/src/media-container.js";
import { worldTurn } from "../../runtime/src/world-media.js";
import { mediaContainer } from "../container.mjs";
import { runMedia } from "../runner.mjs";
import { previewWind } from "../src/radio/set.js";
import { answer, files, ink } from "./fixture.mjs";

it("delivers concurrent warm turns across worlds and replaces failed renderers", async () => {
  const children = [];
  const spawns = channel("child_process");
  const record = ({ process }) => children.push(process);
  spawns.subscribe(record);
  // Force one real V8 heap exhaustion at startup, without pressuring the test runner.
  const launches = channel("tracing:child_process.spawn:start");
  const starve = ({ options }) => {
    if (options.args.at(-1) !== "free") return;
    const cap = options.args.findIndex((arg) => arg.startsWith("--max-old-space-size="));
    if (cap >= 0) options.args[cap] = "--max-old-space-size=4";
    launches.unsubscribe(starve);
  };
  launches.subscribe(starve);
  const server = mediaContainer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const jobs = [];
  const pair = Promise.withResolvers();
  let reads = 0;
  let uploads = 0;
  let installing = false;
  let overlap = false;
  const art = new Map();
  const install = (name) => {
    const sounds = Object.fromEntries(
      ["dark", "daylight", "illuminated"].map((light) => ["light." + light, "wind.wav"]),
    );
    const tile = ink.pieces["place.illuminated"];
    const painted = Buffer.from(files[tile], "base64")
      .toString()
      .replace("#3a3028", name === "ink" ? "#3a3028" : "#ff0000");
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        look: { ...ink, sounds, style: name },
        files: {
          ...files,
          [tile]: Buffer.from(painted).toString("base64"),
          "wind.wav": Buffer.from(previewWind(10)).toString("base64"),
        },
      }),
    );
    const digest = createHash("sha256").update(bytes).digest("hex");
    art.set("factory/" + digest + ".json", bytes);
    return { digest, look: { sounds: true }, facts: ink.facts };
  };
  const container = {
    running: false,
    start() {
      this.running = true;
    },
    async setInactivityTimeout() {},
    getTcpPort: () => ({
      async fetch(url, init) {
        if (init.method === "PUT") {
          uploads++;
          if (installing) overlap = true;
          installing = true;
        }
        if (init.method === "POST") {
          jobs.push(new URL(url).pathname);
          if (jobs.length === 2) pair.resolve();
          await pair.promise;
        }
        const response = await fetch(
          url.replace("http://factory", "http://127.0.0.1:" + server.address().port),
          init,
        );
        if (init.method === "PUT") installing = false;
        return response;
      },
    }),
  };
  // Cold startup and a stopped child may outlive the turn. Await the slot's
  // completion before checking the actual renderer output and child exits.
  const pending = new Map();
  const store = () => ({
    async shipped() {},
    async beginTurn(_, holder, clip) {
      pending.set(clip, Promise.withResolvers());
      return true;
    },
    async finishTurn(_, holder, clip, content) {
      pending.get(clip).resolve(content);
    },
    collectTurn(_, holder, clip) {
      return pending.get(clip).promise;
    },
  });
  const slot = {
    fetch: mediaSlot({ container, retain() {} }, undefined, store, {
      async get(key) {
        reads++;
        return { arrayBuffer: async () => art.get(key).buffer };
      },
    }),
  };
  const factory = {
    ...containerFactory(() => slot),
    settings: install("ink"),
    store,
    retain: (start) => start(),
  };
  const allowed = ["picture", "ambient_sound"];
  const turn = {
    scope: { tenantId: "t", worldId: "w", timelineId: "l", spaceId: "s" },
    holder: "Ada",
    grant: async () => ({ allowed, granted: allowed }),
    presents: "both",
    answer: { ...answer, look: { ...answer.look, name: "Lighthouse hall" } },
  };
  async function complete(t, result) {
    if (!result.clip) return result;
    const late = await worldTurn(factory, { ...t, clip: result.clip }, "radio");
    expect(result.content.at(-1).text).toContain(result.clip);
    const inline = result.content.slice(0, -1);
    return {
      content: inline.some((block) => block.type === "audio")
        ? [...late.content, ...inline]
        : [...inline, ...late.content],
    };
  }
  const picture = (t) => worldTurn(factory, t, "pictures");
  const types = (result) => result.content.map((block) => block.type);
  const workers = () => children.filter((child) => child.spawnargs?.at(-1) === "free");
  try {
    const failed = await complete(turn, await worldTurn(factory, turn, "both"));
    expect(failed.content[0].text).toContain("Picture unavailable.");
    expect(failed.content.at(-1).type).toBe("audio");
    expect(workers()[0].signalCode).toBe("SIGABRT");
    // The aborted renderer's replacement starts cold. The next pair must be inline.
    const first = await complete(turn, await worldTurn(factory, turn, "both"));
    expect(types(first)).toEqual(["text", "image", "text", "audio"]);
    expect(jobs.toSorted()).toEqual(["/draw", "/draw", "/sound"]);
    expect(workers()).toHaveLength(3);
    expect(
      await worldTurn(factory, { ...turn, answer: { ...turn.answer, turn: 73 } }, "both"),
    ).toEqual(first);
    const denied = await worldTurn(
      factory,
      { ...turn, grant: async () => ({ allowed, granted: [] }) },
      "both",
    );
    expect(types(denied)).toEqual(["text", "text"]);
    expect(jobs).toHaveLength(3);
    const other = { ...turn, holder: "Bea" };
    const away = { ...turn, scope: { ...turn.scope, worldId: "other" } };
    const pictures = await Promise.all([picture(other), picture(away)]);
    expect(pictures.map(types)).toEqual([
      ["text", "image"],
      ["text", "image"],
    ]);
    expect(jobs.slice(3)).toEqual(["/draw", "/draw"]);
    expect([reads, uploads, workers().length]).toEqual([1, 1, 3]);
    // The optimized PCM path must deliver the same mastered MP3 as the shell.
    const doorway = await worldTurn(factory, { ...turn, door: true }, "sound");
    const assets = JSON.parse(
      new TextDecoder().decode(art.get("factory/" + factory.settings.digest + ".json")),
    );
    const frame = await runMedia(
      "sound",
      Buffer.from(
        JSON.stringify({
          ...assets,
          answer: turn.answer,
          door: true,
          kind: "clip",
        }) + "\n",
      ),
    );
    expect(doorway.content[0].text).toContain("A door.");
    expect(
      doorway.content[1].data === frame.subarray(frame.indexOf(10) + 1).toString("base64"),
    ).toBe(true);
    expect(doorway.content[1].data === first.content[3].data).toBe(false);
    const gallery = await worldTurn(
      factory,
      { ...turn, answer: { ...turn.answer, look: { ...answer.look, name: "Chart gallery" } } },
      "sound",
    );
    expect(gallery.content[0].text).toContain("Chart gallery");
    expect(gallery.content[1].data === first.content[3].data).toBe(true);
    factory.settings = install("charcoal");
    const changed = await picture(turn);
    expect(types(changed)).toEqual(["text", "image"]);
    expect(changed.content[1].data === first.content[1].data).toBe(false);
    expect([reads, uploads, workers().length]).toEqual([2, 2, 3]);
    // Both packs are misses. A second upload cannot displace the first
    // between installation and dispatch, even when both worlds start together.
    const simultaneous = await Promise.all(
      ["ink", "sepia"].map((style) =>
        worldTurn({ ...factory, settings: install(style) }, { ...away, holder: style }, "pictures"),
      ),
    );
    expect(overlap).toBe(false);
    expect(simultaneous.map((result) => result.content[1]?.data === first.content[1].data)).toEqual(
      [true, false],
    );
    expect(simultaneous[1].content[1]?.data === changed.content[1].data).toBe(true);
    for (const fault of ["crash", "hang"]) {
      const child = workers().at(-1);
      // Stop before dispatch so a fast draw cannot win the race with the fault.
      child.kill("SIGSTOP");
      const exited = once(child, "exit");
      const who = { ...turn, holder: fault };
      const request = new Promise((resolve) => {
        const posted = (req) => {
          if (req.url !== "/draw") return;
          server.off("request", posted);
          resolve();
        };
        server.on("request", posted);
      });
      const result = picture(who);
      await request;
      if (fault === "crash") child.kill("SIGKILL");
      expect((await complete(who, await result)).content[0].text).toContain("Picture unavailable.");
      await exited;
      const replacement = await complete(who, await picture(who));
      expect(types(replacement)).toEqual(["text", "image"]);
      expect(await picture(who)).toEqual(replacement);
    }
  } finally {
    launches.unsubscribe(starve);
    spawns.unsubscribe(record);
    server.closeAllConnections();
    server.close();
  }
});
