// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 2
// test-claim: What a server answered before it closed on a file still being sent is what the sender
//   reports, and a server that closes without an answer is reported as that.

// Issue 2318, over real loopback sockets: the media journeys send every file with `exchange`.
import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { expect, it, onTestFinished } from "vitest";
import { exchange } from "./media-world.js";

const REFUSAL = `{"error":"media_too_large"}`;
const ANSWER = `HTTP/1.1 413 Payload Too Large\r\ncontent-type: application/json\r\ncontent-length: ${REFUSAL.length}\r\nconnection: close\r\n\r\n${REFUSAL}`;

/** A server that says `answer` to a file's first bytes and closes; the file's rest comes only then. */
async function refusing(answer: string) {
  const closed = Promise.withResolvers<void>();
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () =>
      socket.end(answer, () => {
        socket.destroy();
        closed.resolve();
      }),
    );
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  onTestFinished(() => void server.close());
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent++ > 0) await closed.promise;
      // Never ends by itself, as a file the server wants no more of.
      if (sent > 64) return new Promise(() => {});
      controller.enqueue(new Uint8Array(1024));
    },
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  return [url, { method: "POST", body, duplex: "half" } as RequestInit] as const;
}

it("reports the answer given before the connection closed, and says when there was none", async () => {
  // The case is real: a plain fetch loses the answer to its own failed write.
  await expect(fetch(...(await refusing(ANSWER)))).rejects.toMatchObject({
    cause: { message: "write EPIPE" },
  });
  expect(await exchange(...(await refusing(ANSWER)))).toEqual({
    status: 413,
    body: JSON.parse(REFUSAL),
  });
  for (const cut of ["", ANSWER.slice(0, -5)])
    await expect(exchange(...(await refusing(cut)))).rejects.toThrow(
      "the server closed the connection without a whole answer",
    );
});
