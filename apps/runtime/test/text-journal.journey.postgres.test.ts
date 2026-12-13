import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import { expect, it, onTestFinished } from "vitest";
import { runTextClient } from "../../../packages/client/text/text-client.js";

it("reads Journal feed, away summary and the caller cursor against dev:world without acknowledging", async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), "text-journal-"));
  const child = spawn(process.execPath, ["scripts/dev-world.mjs", "--port", "0"], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, TMPDIR: temporary },
  });
  onTestFinished(() => cleanup());
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const exited = once(child, "exit");
  let cleanupRun: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupRun ??= (async () => {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        const [code] = await exited;
        expect(code, stderr).toBe(0);
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    })());
  try {
    const line = await Promise.race([
      once(createInterface({ input: child.stdout }), "line").then(([first]) => first as string),
      exited.then(() => {
        throw new Error(`dev:world exited before ready\n${stderr}`);
      }),
    ]);
    const { origin, scope, player } = JSON.parse(line);
    const post = async (route: string, credential: string, fields: object) => {
      const response = await fetch(new URL(`/v1/runtime/${route}`, origin), {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify(fields),
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    const rain = await post("commands", player.credential, {
      schemaVersion: 1,
      ...scope,
      routingEpoch: "1",
      authorityEpoch: "1",
      command: encodeCanonicalNode({
        schemaVersion: 1,
        commandId: 'text-journal-rain  "storm"\\end',
        type: "world.weather.set",
        target: {
          version: 1,
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          timelineId: scope.timelineId,
          kind: "world",
          id: scope.worldId,
        },
        expected: {},
        issuedAt: "2026-12-01T00:00:00.000Z",
        context: { version: 1, correlationId: "text-journal", requestId: "text-journal-rain" },
        attribution: { effectiveActorId: "text-reader", causalRootActionId: "text-journal-rain" },
        payload: { schemaVersion: 2, rainIntensity: 1000 },
      }),
    });
    expect(decodeCanonicalNode(rain)).toMatchObject({ outcome: "committed" });
    const printed: string[] = [];
    let remainingValidReads = Infinity;
    let receipt = "";
    const input = async function* () {
      yield "journal";
      const output = printed.find((text) => text.startsWith("Journal feed: "))!;
      const [feedLine, summaryLine] = output.trimEnd().split("\n");
      const feed = JSON.parse(feedLine!.slice("Journal feed: ".length));
      const summary = JSON.parse(summaryLine!.slice("Journal summary: ".length));
      expect(feed.map((item: { text: string }) => item.text)).toEqual(["It is raining."]);
      expect(summary.items.map((item: { text: string }) => item.text)).toEqual(["It is raining."]);
      expect(summary).toMatchObject({
        ...scope,
        label: "Summary of events",
        method: "deterministic-grouping",
        fromSimulationTime: "8640000000",
        toSimulationTime: "8640000000",
      });
      receipt = summary.readThroughEventId;
      expect(receipt).toBe('text-journal-rain  "storm"\\end:event:0');
      expect(summary.items[0].sourceEventIds).toContain(receipt);
      yield `journal ${JSON.stringify(receipt)}`;
      remainingValidReads = 1;
      yield "journal";
      remainingValidReads = Infinity;
      yield "journal extra extra";
      yield 'journal "unterminated';
      yield 'journal "cursor" trailing';
      yield 'journal ""';
      yield 'journal " cursor "';
      yield "journal";
      expect(printed.filter((text) => text.startsWith("Journal feed: ")).at(-1)).toBe(output);
      await post("away-summary/read", player.credential, {
        version: 1,
        ...scope,
        readThroughEventId: receipt,
      });
      yield "journal";
      yield "help";
      yield "quit";
    };
    const client = await runTextClient({
      origin,
      scope,
      input: input(),
      credential: async () =>
        remainingValidReads-- > 0 ? player.credential : "invalid-credential",
      output: { write: (text) => printed.push(text) },
    });
    try {
      await client.done;
    } finally {
      await client.stop();
    }
    const journals = printed.filter((text) => text.startsWith("Journal feed: "));
    expect(journals).toHaveLength(4);
    for (const index of [1, 3]) {
      const summary = JSON.parse(
        journals[index]!.trimEnd().split("\n")[1]!.slice("Journal summary: ".length),
      );
      expect(summary.items).toEqual([]);
      expect(summary.readThroughEventId).toBeNull();
    }
    expect(printed).toContain("journal refused: malformed-token\n");
    expect(printed.filter((text) => text === "usage: journal [afterEventId]\n")).toHaveLength(5);
    expect(printed.at(-1)).toContain("journal [afterEventId]");
    expect(printed.join("")).not.toContain(player.credential);
    expect(printed.join("")).not.toContain("invalid-credential");
  } finally {
    await cleanup();
  }
});
