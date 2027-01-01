// test-tier: 0
// test-seconds: 1
// test-claim: A file in an /mcp call reaches the world whole however its body is cut, only for an
//   identified send whose whole message is well formed, and never past its own kind's limit

// Issue 2228. The guest's /mcp endpoint as a world serves it; its runtime is a stand-in that
// records what reaches them.
import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { placeReads } from "../src/guest-citations.js";
import { handleGuestMcpRequest } from "../src/guest-mcp.js";
import { guestFileTools } from "../src/guest-tools/send-file.js";
import { sharedPlay } from "../src/guest-tools/shared-play.js";
import { readMcpExchange } from "../src/mcp-file.js";
import { handleAdmittedWorldMcpRequest } from "../src/world-mcp-admission.js";
import { memberFileTools } from "../src/world-mcp-media.js";
import type { WorldMcpReadApplication } from "../src/world-mcp-reads.js";
import { runsTool } from "../src/world-mcp-server.js";

const WORLD = "https://world.example";
const EXCHANGE = 128 * 1024;
const PLAYER = { token: "guest" };
const ARGUMENTS = { ...PLAYER, kind: "photo", agree: "a".repeat(64) };

/** Posts `body` in chunks of `size`; answers with what the games were asked and how much was read. */
async function post(body: string, size: number, refuses = false, changed: object = {}) {
  const bytes = new TextEncoder().encode(body);
  let read = 0;
  const asked: { path: string; file?: Buffer | "broken off" }[] = [];
  const answer = (await handleGuestMcpRequest(
    new Request(`${WORLD}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...changed,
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
      games: async () =>
        Response.json({ scope: { tenantId: "t", worldId: "w", timelineId: "l", spaceId: "s" } }),
      runtime: async (request) => {
        const path = new URL(request.url).pathname.split("/").at(-1)!;
        if (placeReads.get(request) === "commandContext")
          return Response.json({ error: "unavailable" }, { status: 503 });
        if (path === "world") return Response.json({ assists: false });
        if (path !== "send") {
          asked.push({ path });
          return Response.json({ agreed: true });
        }
        if (refuses) return Response.json({ error: "media_consent_needed" }, { status: 403 });
        const file = await request.arrayBuffer().then(Buffer.from, () => "broken off" as const);
        asked.push({ path, file });
        return Response.json({ upload: { state: "passed", uploadId: "upload-1", kind: "photo" } });
      },
    },
  )) as Response;
  return { status: answer.status, text: await answer.text(), asked, read };
}

const quoted = (value: unknown) => JSON.stringify(value).slice(0, -1);
/** A call as the MCP SDK's own client writes it: `jsonrpc` and `id` after the file. */
const call = (upload: string, args: object = ARGUMENTS, end = '}},"jsonrpc":"2.0","id":1}') =>
  `{"method":"tools/call","params":{"name":"play_media_send","arguments":${quoted(args)},"upload":"${upload}"${end}`;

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
      `{"params":{"name":"play_media_send",${given}},"jsonrpc":"2.0","id":1}`,
      `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"name":"play_media_send",${given}}}`,
      `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"play_media",${given}}}`,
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
    `{"params":{"name":"play_media_send",${given}},"method":"tools/call","jsonrpc":"2.0","id":1}`,
    `{"method":"tools/call","params":{${given},"name":"play_media_send"},"jsonrpc":"2.0","id":1}`,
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
    '},"name":"play_media"},"jsonrpc":"2.0","id":1}',
    ',"token":"another"}},"jsonrpc":"2.0","id":1}',
    ',"upload":"AAAA"}},"jsonrpc":"2.0","id":1}',
  ]) {
    const { status, asked } = await post(call(upload, ARGUMENTS, end), 16_384);
    expect([status, asked.at(-1)], end).toEqual([400, { path: "send", file: "broken off" }]);
  }
});

it("sends a file only under an id the MCP SDK takes, and in an exchange it runs", async () => {
  for (const file of [randomBytes(64), randomBytes(200 * 1024)]) {
    const upload = file.toString("base64");
    for (const id of ["1.5", "null", "true", "{}", "[1]"]) {
      const { status, asked } = await post(
        call(upload, ARGUMENTS, `}},"jsonrpc":"2.0","id":${id}}`),
        16_384,
      );
      expect(status, id).toBe(400);
      expect(
        asked.filter((one) => one.file instanceof Buffer),
        id,
      ).toEqual([]);
      // Before the file, it is refused before anything is asked.
      const named = `{"jsonrpc":"2.0","id":${id},${call(upload, ARGUMENTS, "}}}").slice(1)}`;
      expect((await post(named, 16_384)).asked, id).toEqual([]);
    }
    for (const id of ["7", '"seven"']) {
      const sent = await post(call(upload, ARGUMENTS, `}},"jsonrpc":"2.0","id":${id}}`), 16_384);
      expect(file.equals(sent.asked.at(-1)!.file as Buffer), id).toBe(true);
    }
    // Members of the envelope the SDK refuses, known only after the file, and headers it refuses.
    for (const [end, headers] of [
      ['}},"jsonrpc":"2.0","id":1,"more":1}', {}],
      ['},"_meta":1},"jsonrpc":"2.0","id":1}', {}],
      [undefined, { accept: "text/plain" }],
      [undefined, { "mcp-protocol-version": "never" }],
    ] as const) {
      const { asked } = await post(call(upload, ARGUMENTS, end), 16_384, false, headers);
      expect(
        asked.filter((one) => one.file instanceof Buffer),
        String(end),
      ).toEqual([]);
    }
  }
});

it("records no yes or no for arguments their tool doesn't take, as guest or member", async () => {
  const scope = { tenantId: "t", worldId: "w", timelineId: "l", spaceId: "s" };
  for (const upload of ["AAAA", randomBytes(200 * 1024).toString("base64")])
    for (const agree of [false, null, "", "A".repeat(64), 1]) {
      expect((await post(call(upload, { ...ARGUMENTS, agree }), 16_384)).asked).toEqual([]);
      for (const [name, args] of [
        ["play_media_send", { token: "guest", kind: "photo", agree }],
        ["media_send", { scope, kind: "photo", agree }],
      ] as const) {
        const asked: string[] = [];
        const fetch = async (request: Request) => {
          asked.push(request.url);
          return Response.json({ scope });
        };
        const body = call(upload, args).replace("play_media_send", name);
        const request = new Request(`${WORLD}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body,
        });
        const files =
          name === "media_send"
            ? memberFileTools({ fetch } as WorldMcpReadApplication, "member", async () => {
                asked.push("charged");
              })
            : guestFileTools(() => sharedPlay({ games: fetch, runtime: fetch }, WORLD, EXCHANGE));
        await readMcpExchange(request, EXCHANGE, {
          ...files,
          runs: (...tried) => runsTool(request, ...tried),
        });
        expect(asked, `${name} ${agree}`).toEqual([]);
      }
    }
});

it("takes a member's file only from a POST, and reads nothing of any other request", async () => {
  const scope = { tenantId: "t", worldId: "w", timelineId: "l", spaceId: "s" };
  const args = { scope, kind: "photo", agree: "a".repeat(64) };
  for (const file of [randomBytes(64), randomBytes(200 * 1024)])
    for (const method of ["PUT", "PATCH", "DELETE", "POST"]) {
      const asked: string[] = [];
      const fetch = async (request: Request) => {
        asked.push(new URL(request.url).pathname.split("/").at(-1)!);
        await request.arrayBuffer();
        return Response.json({ agreed: true });
      };
      const admission = { begin: async () => "member", chargeBody: async () => undefined };
      const request = new Request(`${WORLD}/mcp`, {
        method,
        headers: {
          authorization: "Bearer member",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: call(file.toString("base64"), args).replace("play_media_send", "media_send"),
      });
      const answer = await handleAdmittedWorldMcpRequest(
        { fetch } as unknown as Parameters<typeof handleAdmittedWorldMcpRequest>[0],
        admission as unknown as Parameters<typeof handleAdmittedWorldMcpRequest>[1],
        request,
      );
      if (method === "POST") expect(asked.slice(0, 2)).toEqual(["consent", "send"]);
      else expect([answer.status, asked, request.bodyUsed], method).toEqual([405, [], false]);
    }
});

it("reads no more of a refused file than its own kind may hold, and gives the reason either way", async () => {
  const { agree: _agree, ...unsaid } = ARGUMENTS;
  const sound = { ...unsaid, kind: "sound" };
  const limit = (10 * 1024 * 1024 * 4) / 3;
  const long = call("A".repeat(24 * 1024 * 1024), sound);
  // The last two hold the file's end in the chunk that passes the limit, and in the only one.
  for (const size of [65_536, 3 << 20, 10 << 20, 15 << 20, 13 << 20, 32 << 20]) {
    const over = await post(long, size, true);
    expect(over.status, `chunks of ${size}`).toBe(403);
    expect(over.text).toContain("media_consent_needed");
    expect(over.read, `chunks of ${size}`).toBeLessThan(limit + 3 * size);
    if (size < 13 << 20) expect(over.read).toBeLessThan(long.length);
  }
  // One it may hold is let in, so that the app has the reason as its tool's answer.
  const within = await post(call("A".repeat(1024 * 1024), sound), 65_536, true);
  expect(within.status).toBe(200);
  expect(within.text).toContain("media_consent_needed");
});
