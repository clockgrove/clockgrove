// test-tier: 0
// test-seconds: 1
// test-claim: A file in an /mcp call reaches the world whole however its body is cut, only for an
//   identified send whose whole message is well formed, and never past its own kind's limit

// Issue 2228. The guest's /mcp endpoint as a world serves it; its private games are a stand-in that
// records what reaches them.
import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { handleGuestMcpRequest } from "../src/guest-mcp.js";

const WORLD = "https://world.example";
const EXCHANGE = 128 * 1024;
const PLAYER = { gameId: "00000000-0000-4000-8000-000000002228", token: "guest" };
const ARGUMENTS = { ...PLAYER, kind: "photo", agree: "a".repeat(64) };

/** Posts `body` in chunks of `size`; answers with what the games were asked and how much was read. */
async function post(body: string, size: number, refuses = false) {
  const bytes = new TextEncoder().encode(body);
  let read = 0;
  const asked: { path: string; file?: Buffer | "broken off" }[] = [];
  const answer = (await handleGuestMcpRequest(
    new Request(`${WORLD}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (read >= bytes.length) return controller.close();
            controller.enqueue(bytes.slice(read, read + size));
            read += size;
          },
        },
        { highWaterMark: 0 },
      ),
      duplex: "half",
    } as RequestInit),
    {
      ownOrigin: WORLD,
      games: async (request) => {
        const path = new URL(request.url).pathname.split("/").at(-1)!;
        if (path === "guest-narrator") return Response.json({});
        if (path !== "send") {
          asked.push({ path });
          return Response.json({ agreed: true });
        }
        if (refuses) return Response.json({ error: "media_consent_needed" }, { status: 403 });
        const file = await request.arrayBuffer().then(Buffer.from, () => "broken off" as const);
        asked.push({ path, file });
        return Response.json({ upload: { state: "passed" } });
      },
    },
  )) as Response;
  return { status: answer.status, text: await answer.text(), asked, read };
}

const quoted = (value: unknown) => JSON.stringify(value).slice(0, -1);
/** A call as the MCP SDK's own client writes it: `jsonrpc` and `id` after the file. */
const call = (upload: string, args: object = ARGUMENTS, end = '}},"jsonrpc":"2.0","id":1}') =>
  `{"method":"tools/call","params":{"name":"game_media_send","arguments":${quoted(args)},"upload":"${upload}"${end}`;

it("takes a file whole wherever the body is cut, its end beside the exchange's limit included", async () => {
  const around = EXCHANGE - call("").length;
  for (const length of [100 * 1024, around - 4, around, around + 4, around + 40, 300 * 1024]) {
    const file = randomBytes(Math.floor(length / 4) * 3);
    for (const size of [4_096, 16_384, 65_536, 1 << 20]) {
      const sent = await post(call(file.toString("base64")), size);
      expect(sent.text, `${length} in ${size}`).toContain("passed");
      expect(sent.asked.map(({ path }) => path)).toEqual(["consent", "send"]);
      expect(file.equals(sent.asked[1]!.file as Buffer)).toBe(true);
    }
  }
});

it("asks and sends nothing before the call names its method and tool", async () => {
  for (const file of [randomBytes(64), randomBytes(200 * 1024)]) {
    const upload = file.toString("base64");
    const given = `"arguments":${quoted(ARGUMENTS)},"upload":"${upload}"}`;
    for (const body of [
      // Another method or tool, or none at all.
      `{"params":{"name":"game_media_send",${given}},"jsonrpc":"2.0","id":1}`,
      `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"name":"game_media_send",${given}}}`,
      `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"game_media",${given}}}`,
      `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{${given}}}`,
      // Arguments the tool doesn't have.
      call(upload, { ...ARGUMENTS, kind: "film" }),
      call(upload, { ...ARGUMENTS, more: 1 }),
    ])
      expect((await post(body, 16_384)).asked, body.slice(0, 90)).toEqual([]);
  }
  // Large, with either only after the file: too late to know what it is for.
  const upload = randomBytes(200 * 1024).toString("base64");
  const given = `"arguments":${quoted(ARGUMENTS)},"upload":"${upload}"}`;
  for (const body of [
    `{"params":{"name":"game_media_send",${given}},"method":"tools/call","jsonrpc":"2.0","id":1}`,
    `{"method":"tools/call","params":{${given},"name":"game_media_send"},"jsonrpc":"2.0","id":1}`,
  ]) {
    const { status, asked } = await post(body, 16_384);
    expect([status, asked]).toEqual([413, []]);
  }
});

it("breaks the file off when the rest of the message is not the call it began as", async () => {
  const upload = randomBytes(200 * 1024).toString("base64");
  for (const end of [
    "}}",
    '}},"id":1}',
    '}},"jsonrpc":"2.0"}',
    '}},"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    '},"name":"game_media"},"jsonrpc":"2.0","id":1}',
    ',"token":"another"}},"jsonrpc":"2.0","id":1}',
    ',"upload":"AAAA"}},"jsonrpc":"2.0","id":1}',
  ]) {
    const { status, asked } = await post(call(upload, ARGUMENTS, end), 16_384);
    expect([status, asked.at(-1)], end).toEqual([400, { path: "send", file: "broken off" }]);
  }
});

it("reads no more of a refused file than its own kind may hold, and gives the reason either way", async () => {
  const { agree: _agree, ...unsaid } = ARGUMENTS;
  const sound = { ...unsaid, kind: "sound" };
  const limit = (10 * 1024 * 1024 * 4) / 3;
  const over = await post(call("A".repeat(24 * 1024 * 1024), sound), 65_536, true);
  expect(over.status).toBe(403);
  expect(over.text).toContain("media_consent_needed");
  expect(over.read).toBeLessThan(limit + 3 * 65_536);
  // One it may hold is let in, so that the app has the reason as its tool's answer.
  const within = await post(call("A".repeat(1024 * 1024), sound), 65_536, true);
  expect(within.status).toBe(200);
  expect(within.text).toContain("media_consent_needed");
});
