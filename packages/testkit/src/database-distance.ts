import type { AddressInfo } from "node:net";
import { connect, createServer, type Socket } from "node:net";

/**
 * A loopback TCP proxy to the PostgreSQL server on `port` that holds every chunk `delay.delayMs`,
 * read as it arrives, in each direction, in order: a database that far away from its owner (issue
 * 1968, decision of 2026-12-23 21:00, which measured staging's owner at 46 to 75 ms a round trip).
 * `sent` sees each chunk a client sends, as it arrives, with that client's connection number.
 */
export async function distantDatabase(
  port: number | { upstream: string; listen: string },
  delay: {
    readonly delayMs: number;
    /** Model a local pooler with a distant backend. Enabled per session from the first SQL write. */
    readonly distant?: (connection: number) => boolean;
    readonly beforeSend?: (connection: number, send: () => void) => void;
    readonly beforeReply?: (send: () => void, connection: number) => void;
    readonly sent?: (connection: number, chunk: Buffer) => void;
  },
): Promise<{ readonly port: number; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer((client) => {
    const connection = ++connections;
    client.on("data", (chunk: Buffer) => delay.sent?.(connection, chunk));
    const upstream = typeof port === "number" ? connect(port, "127.0.0.1") : connect(port.upstream);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      // A query's messages arrive in several small writes: Nagle's algorithm would hold each about
      // 40 ms for the last one's acknowledgement, a distance nobody asked for.
      socket.setNoDelay(true);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {
        client.destroy();
        upstream.destroy();
      });
    }
    // Each direction sends its chunks in the order they arrived, each once its delay has passed.
    const relay = (from: Socket, to: Socket) => {
      const queue: { at: number; send: () => void }[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const flush = () => {
        timer = undefined;
        while (queue.length > 0 && (queue[0]?.at ?? 0) <= performance.now()) queue.shift()?.send();
        const next = queue[0];
        if (next !== undefined) timer = setTimeout(flush, next.at - performance.now());
      };
      const later = (send: () => void) => {
        // No distance now, and nothing still under way: a timer would add its own millisecond.
        const ms = delay.distant?.(connection) === false ? 0 : delay.delayMs;
        if (ms === 0 && queue.length === 0) return send();
        const at = Math.max(queue.at(-1)?.at ?? 0, performance.now() + ms);
        queue.push({ at, send });
        timer ??= setTimeout(flush, at - performance.now());
      };
      from.on("data", (chunk) =>
        later(() => {
          const send = () => {
            if (!to.destroyed) to.write(chunk);
          };
          if (from === upstream && delay.beforeReply) delay.beforeReply(send, connection);
          else if (from === client && delay.beforeSend) delay.beforeSend(connection, send);
          else send();
        }),
      );
      from.on("end", () => later(() => to.end()));
    };
    relay(client, upstream);
    relay(upstream, client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if (typeof port !== "number") server.listen(port.listen, resolve);
    else server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: typeof port === "number" ? (server.address() as AddressInfo).port : 0,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
