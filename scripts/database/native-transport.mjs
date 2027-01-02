import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";

// Startup request codes of PostgreSQL's protocol 3 ("Message Formats").
const CANCEL_REQUEST = 80877102;
const SSL_REQUEST = 80877103;
const GSS_ENCRYPTION_REQUEST = 80877104;
/** PgBouncer's reset query: ends what one client left on a session before the next client gets it. */
const RESET = Buffer.from("Q\0\0\0\x10DISCARD ALL\0", "latin1");
const TERMINATE = Buffer.from("X\0\0\0\x04", "latin1");

/**
 * A loopback TCP endpoint for workerd in front of the fixture's abstract socket. With
 * `reuseSessions`, a session a client ends cleanly (Terminate, idle, nothing in flight) is reset
 * with `DISCARD ALL` and handed to the next client with the same startup packet, as a pooler such
 * as Hyperdrive or PgBouncer does, so the next connection starts no PostgreSQL backend. Without it
 * the bridge only copies bytes, and every connection is a new session. Either way it serves
 * `connections` clients at a time and the next one waits for its turn, as a pooler's does: the
 * runtime opens a connection per operation, and a refused one fails whatever work drew it.
 * See docs/adr/clockgrove-adr-test-session-reuse.md.
 */
// Called only by the active disposable fixture's closure, never from discovered connection data.
export async function withOwnedPostgresWireBridge(
  socketPath,
  operation,
  { connections = 16, reuseSessions = false } = {},
) {
  assert(socketPath.startsWith("\0clockgrove-"), "owned abstract fixture socket required");
  const sockets = new Set();
  /** Every open session, by its PostgreSQL socket; the idle ones, oldest first. */
  const sessions = new Map();
  const idle = [];
  const track = (socket) => {
    sockets.add(socket);
    // Longer than one kernel call may hold a transaction idle (WORLD_COMMAND_TIMEOUTS, 30 s), so
    // the bridge never ends a session PostgreSQL would keep.
    socket.setTimeout(35_000, () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    return socket;
  };
  const copy = (incoming, upstream, first = Buffer.alloc(0)) => {
    for (const socket of [incoming, upstream]) {
      socket.on("error", () => {
        incoming.destroy();
        upstream.destroy();
      });
      socket.on("close", () => {
        incoming.destroy();
        upstream.destroy();
      });
    }
    // No protocol interpretation, SQL, synthetic replies or credential substitution.
    if (first.length > 0) upstream.write(first);
    incoming.pipe(upstream);
    upstream.pipe(incoming);
  };
  const forget = (session) => {
    sessions.delete(session.socket);
    const at = idle.indexOf(session);
    if (at >= 0) idle.splice(at, 1);
  };
  const open = (key, packet) => {
    // Never more PostgreSQL sessions than clients the bridge admits: the oldest idle one makes room.
    const evicted = sessions.size >= connections ? idle.shift() : undefined;
    if (evicted !== undefined) {
      evicted.state = "ending";
      evicted.socket.end(TERMINATE);
    }
    const socket = track(net.createConnection(socketPath));
    const session = {
      socket,
      key,
      greeting: undefined,
      opening: [],
      state: "active",
      client: /** @type {import("node:net").Socket | undefined} */ (undefined),
      status: 0x49,
      inFlight: 0,
      unsynced: false,
      reset: false,
      messages: messageReader(),
    };
    sessions.set(socket, session);
    socket.on("data", (chunk) => serverData(session, chunk));
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      forget(session);
      session.client?.destroy();
    });
    socket.write(packet);
    return session;
  };
  const serverData = (session, chunk) => {
    if (session.state === "ending") return;
    const { bytes, found } = session.messages(chunk);
    for (const { type, start, end } of found) {
      if (session.state === "idle") {
        // A message to an idle session (its termination, a reload) means it is no longer as reset.
        session.socket.destroy();
        return;
      }
      if (session.state === "resetting") {
        if (type === "C")
          session.reset = bytes.toString("latin1", start + 5, end - 1) === "DISCARD ALL";
        else if (type === "Z" && session.reset && bytes[start + 5] === 0x49) {
          session.state = "idle";
          idle.push(session);
        } else if (!"SNA".includes(type)) session.socket.destroy();
        continue;
      }
      if (session.greeting === undefined) {
        // Only a session that opened without a password exchange or an error can be replayed.
        const authenticated = type !== "R" || bytes.readUInt32BE(start + 5) === 0;
        if (type === "E" || !authenticated) session.opening = undefined;
        session.opening?.push(bytes.subarray(start, end));
        if (type === "Z")
          session.greeting = session.opening ? Buffer.concat(session.opening) : null;
      } else if (type === "Z") session.inFlight -= 1;
      if (type === "Z") session.status = bytes[start + 5];
    }
    if (session.state === "active" && bytes.length > 0) session.client?.write(bytes);
  };
  const attach = (session, incoming) => {
    session.state = "active";
    session.client = incoming;
    session.inFlight = 0;
    session.unsynced = false;
    session.reset = false;
    const messages = messageReader();
    incoming.on("data", (chunk) => {
      const { bytes, found } = messages(chunk);
      for (const { type, start } of found) {
        if (type === "X") {
          session.socket.write(bytes.subarray(0, start));
          release(session);
          return;
        }
        if ("QFS".includes(type)) session.inFlight += 1;
        if ("PBEDCH".includes(type)) session.unsynced = true;
        if (type === "S") session.unsynced = false;
      }
      if (bytes.length > 0) session.socket.write(bytes);
    });
    incoming.on("error", () => incoming.destroy());
    incoming.on("close", () => {
      // A client gone without Terminate leaves its session to PostgreSQL to end, as before.
      if (session.client === incoming) session.socket.destroy();
    });
  };
  const release = (session) => {
    const client = session.client;
    session.client = undefined;
    client.removeAllListeners("data");
    client.end();
    // `status` is ReadyForQuery's: 0x49 ("I") is idle outside a transaction.
    if (
      !session.greeting ||
      session.inFlight !== 0 ||
      session.unsynced ||
      session.status !== 0x49 ||
      session.socket.destroyed
    )
      session.socket.destroy();
    else {
      session.state = "resetting";
      session.socket.write(RESET);
    }
  };
  const serve = (incoming) => {
    let received = Buffer.alloc(0);
    const startup = (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (received.length < 8 || received.length < received.readUInt32BE(0)) return;
      const packet = received.subarray(0, received.readUInt32BE(0));
      const rest = received.subarray(packet.length);
      const code = packet.readUInt32BE(4);
      if (code === SSL_REQUEST || code === GSS_ENCRYPTION_REQUEST) {
        // The fixture's server has neither; it answers "N" itself.
        incoming.write("N");
        received = Buffer.alloc(0);
        if (rest.length > 0) startup(rest);
        return;
      }
      incoming.off("data", startup);
      if (code === CANCEL_REQUEST || rest.length > 0) {
        copy(incoming, track(net.createConnection(socketPath)), received);
        return;
      }
      const key = packet.toString("base64");
      const reused = idle.findLastIndex((session) => session.key === key);
      if (reused < 0) {
        attach(open(key, packet), incoming);
        return;
      }
      const [session] = idle.splice(reused, 1);
      attach(session, incoming);
      incoming.write(session.greeting);
    };
    incoming.on("data", startup);
    incoming.on("error", () => incoming.destroy());
  };
  /** The clients past `connections`, oldest first: each begins once one before it has left. */
  const waiting = [];
  let admitted = 0;
  const admit = (incoming) => {
    admitted += 1;
    incoming.once("close", () => {
      admitted -= 1;
      waiting.shift()?.();
    });
    if (reuseSessions) serve(incoming);
    else copy(incoming, track(net.createConnection(socketPath)));
  };
  const server = net.createServer((incoming) => {
    track(incoming);
    if (admitted < connections) {
      admit(incoming);
      return;
    }
    // Nothing of it is read until then: its startup packet waits in the socket.
    const begin = () => {
      incoming.off("close", leave);
      incoming.off("error", fail);
      admit(incoming);
    };
    const leave = () => {
      const at = waiting.indexOf(begin);
      if (at >= 0) waiting.splice(at, 1);
    };
    const fail = () => incoming.destroy();
    incoming.on("close", leave);
    incoming.on("error", fail);
    waiting.push(begin);
  });
  try {
    await /** @type {Promise<void>} */ (
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: "127.0.0.1", port: 0 }, resolve);
      })
    );
    const address = server.address();
    assert(address && typeof address !== "string", "owned loopback endpoint missing");
    return await operation(address.port);
  } finally {
    // An idle session ends with Terminate; once its socket closes, its backend has left
    // pg_stat_activity.
    const ending = idle.splice(0).map(async ({ socket }) => {
      const closed = once(socket, "close").catch(() => undefined);
      socket.end(TERMINATE);
      await closed;
    });
    await Promise.all(ending);
    for (const socket of sockets) socket.destroy();
    if (server.listening)
      await /** @type {Promise<void>} */ (
        new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        )
      );
  }
}

/**
 * Splits one direction of a protocol 3 connection after its startup packet into whole messages:
 * a type byte, then a length that counts itself. Each call returns the bytes of the messages the
 * chunk completes and each message's type and bounds within them. An unfinished message's chunks
 * are joined only once it is whole: PostgreSQL's `statement_timeout` already runs while a large
 * Bind arrives, so its bytes may not be copied again for every chunk.
 */
function messageReader() {
  let pending = [];
  let held = 0;
  /** The bytes the next message needs, as far as its header says: five for the header itself. */
  let needed = 5;
  return (chunk) => {
    pending.push(chunk);
    held += chunk.length;
    const found = [];
    if (held < needed) return { bytes: Buffer.alloc(0), found };
    const bytes = pending.length === 1 ? chunk : Buffer.concat(pending, held);
    let offset = 0;
    needed = 5;
    while (bytes.length - offset >= 5) {
      const length = 1 + bytes.readUInt32BE(offset + 1);
      if (bytes.length - offset < length) {
        needed = length;
        break;
      }
      found.push({ type: String.fromCharCode(bytes[offset]), start: offset, end: offset + length });
      offset += length;
    }
    const rest = bytes.subarray(offset);
    pending = rest.length === 0 ? [] : [rest];
    held = rest.length;
    return { bytes: bytes.subarray(0, offset), found };
  };
}
