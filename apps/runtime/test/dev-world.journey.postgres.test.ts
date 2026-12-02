import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));

// `pnpm dev:world` serves the page and the observer's world at the URL it prints; Ctrl-C removes its database.
it("runs pnpm dev:world", async () => {
  const child = spawn(process.execPath, ["scripts/dev-world.mjs"], {
    cwd: root,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  const printed = new Promise<[URL, string]>((resolve) => {
    const read = (chunk: string) => {
      output += chunk;
      const url = /Open: +(\S+)/u.exec(output)?.[1];
      const credential = /credential "([^"]+)"/u.exec(output)?.[1];
      if (url && credential) resolve([new URL(url), credential]);
    };
    child.stdout.setEncoding("utf8").on("data", read);
    child.stderr.setEncoding("utf8").on("data", read);
  });
  try {
    const [url, credential] = await Promise.race([
      printed,
      exited.then((code) => Promise.reject(new Error(`dev:world exited ${code}\n${output}`))),
    ]);
    const response = await fetch(url);
    expect([response.status, response.headers.get("content-type"), await response.text()]).toEqual([
      200,
      expect.stringContaining("text/html"),
      expect.stringContaining('<div id="root"></div>'),
    ]);
    const { entries } = (await fetch(new URL("/v1/runtime/world-directory", url), {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ version: 1 }),
    }).then((answer) => answer.json())) as {
      entries: [Record<"tenantId" | "worldId" | "timelineId" | "spaceId", string>];
    };
    const [{ tenantId, worldId, timelineId, spaceId }] = entries;
    expect([entries.length, url.pathname, credential]).toEqual([
      1,
      `/worlds/${tenantId}/${worldId}/${timelineId}/${spaceId}`,
      "hall-observer",
    ]);
  } finally {
    if (child.exitCode === null) process.kill(-(child.pid as number), "SIGINT");
  }
  const database = /creating directory (\S+)\/data/u.exec(output)?.[1];
  expect([await exited, typeof database, existsSync(database as string)]).toEqual([
    0,
    "string",
    false,
  ]);
}, 60_000);

// `node scripts/capture-world.mjs --help` prints its usage and exits 0.
it("prints capture-world's usage", () => {
  const help = spawnSync(process.execPath, ["scripts/capture-world.mjs", "--help"], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  expect([help.status, help.stdout], help.stderr).toEqual([0, expect.stringContaining("Usage:")]);
}, 30_000);
