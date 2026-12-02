import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));

// `pnpm playground` serves the playground pack to its owner with no model key or cloud account,
// prints its MCP line, and Ctrl-C removes its database.
it("runs pnpm playground", async () => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/API_KEY|CLOUDFLARE|NEON/u.test(name)),
  );
  const child = spawn(process.execPath, ["scripts/playground.mjs"], {
    cwd: root,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  let output = "";
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  const printed = new Promise<[URL, string, string, string]>((resolve) => {
    const read = (chunk: string) => {
      output += chunk;
      const url = /Open: +(\S+)/u.exec(output)?.[1];
      const credential = /credential "([^"]+)"/u.exec(output)?.[1];
      const [, mcp, token] =
        /MCP: +(\S+) with header "Authorization: Bearer (\S+)"/u.exec(output) ?? [];
      if (url && credential && mcp && token) resolve([new URL(url), credential, mcp, token]);
    };
    child.stdout.setEncoding("utf8").on("data", read);
    child.stderr.setEncoding("utf8").on("data", read);
  });
  try {
    const [url, credential, mcp, token] = await Promise.race([
      printed,
      exited.then((code) => Promise.reject(new Error(`playground exited ${code}\n${output}`))),
    ]);
    expect(output).toContain("Playground: clockgrove.playground@1.1.0 (");
    expect(output).toContain(`credential "playground-owner" (the world's owner)`);
    expect([new URL(mcp).origin, output]).toEqual([
      url.origin,
      expect.stringContaining(
        `Agent:   claude mcp add --transport http clockgrove-playground ${mcp} --header "Authorization: Bearer ${token}"`,
      ),
    ]);
    const response = await fetch(url);
    expect([response.status, response.headers.get("content-type"), await response.text()]).toEqual([
      200,
      expect.stringContaining("text/html"),
      expect.stringContaining('<div id="root"></div>'),
    ]);
    const post = (route: string, body: unknown) =>
      fetch(new URL(route, url), {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const { entries } = (await post("/v1/runtime/world-directory", { version: 1 }).then((answer) =>
      answer.json(),
    )) as { entries: [Record<"tenantId" | "worldId" | "timelineId" | "spaceId", string>] };
    const [{ tenantId, worldId, timelineId, spaceId }] = entries;
    expect([entries.length, url.pathname, spaceId]).toEqual([
      1,
      `/worlds/${tenantId}/${worldId}/${timelineId}/${spaceId}`,
      "playground.plane",
    ]);
    const inspected = await post("/v1/runtime/runtime-state", {
      schemaVersion: 1,
      tenantId,
      worldId,
      timelineId,
      spaceId,
    });
    expect(inspected.status).toBe(200);
    // The playground API answers its owner only.
    const pack = (token: string) =>
      fetch(new URL("/playground/v1/pack", url), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{}",
      }).then(async (answer) => [answer.status, await answer.json()]);
    expect(await pack("outsider-session-token")).toEqual([403, { error: "playground_refused" }]);
    expect(await pack(credential)).toEqual([
      200,
      expect.objectContaining({
        metadata: {
          name: "clockgrove.playground",
          version: "1.1.0",
          content: { entities: 3, places: 1, rules: 1, scenarios: 1, art: 0 },
        },
      }),
    ]);
  } finally {
    if (child.exitCode === null) process.kill(-(child.pid as number), "SIGINT");
  }
  const databases = [...output.matchAll(/creating directory (\S+)\/data/gu)].map(([, at]) => at);
  expect([
    await exited,
    databases.length,
    databases.filter((at) => existsSync(at as string)),
  ]).toEqual([0, 1, []]);
}, 60_000);
