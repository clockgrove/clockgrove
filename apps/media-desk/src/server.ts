// The desk's HTTP face. Answers are JSON; no answer ever echoes the bytes or words of a refused file.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type Desk, MAX_BYTES } from "./desk.js";
import { REFUSAL_STATUS, type Refusal } from "./refusals.js";

const JSON_LIMIT = 16 * 1024;
const ID = /^\/appeals\/([0-9a-f-]{36})$/;
const OWNER_DECIDE = /^\/owner\/appeals\/([0-9a-f-]{36})$/;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function bearer(request: IncomingMessage): string {
  const match = /^Bearer ([^\s]+)$/.exec(request.headers.authorization ?? "");
  return match?.[1] ?? "";
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
}

function sendRefusal(response: ServerResponse, refused: Refusal): void {
  send(response, REFUSAL_STATUS[refused.category], refused);
}

/** Reads the body up to `cap` bytes; undefined once it grows past the cap (read bytes zeroed). */
function readCapped(request: IncomingMessage, cap: number): Promise<Uint8Array | undefined> {
  if (Number(request.headers["content-length"]) > cap) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const zero = () => {
      for (const chunk of chunks) chunk.fill(0);
    };
    const stop = () => {
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size <= cap) {
        chunks.push(chunk);
        return;
      }
      chunk.fill(0);
      stop();
      request.pause();
      zero();
      resolve(undefined);
    };
    const onEnd = () => {
      stop();
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      zero();
      resolve(bytes);
    };
    const onError = (error: Error) => {
      stop();
      zero();
      reject(error);
    };
    request.on("data", onData);
    request.on("end", onEnd);
    request.on("error", onError);
  });
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const bytes = await readCapped(request, JSON_LIMIT);
  if (bytes === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function field(body: Record<string, unknown> | undefined, name: string): string {
  const value = body?.[name];
  return typeof value === "string" ? value : "";
}

export function createDeskServer(desk: Desk, options: { readonly ownerToken: string }): Server {
  const ownerDigest = digest(options.ownerToken);
  const isOwner = (request: IncomingMessage) =>
    timingSafeEqual(digest(bearer(request)), ownerDigest);

  async function intake(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const admitted = await desk.admit(bearer(request));
    if ("error" in admitted) {
      // The unread body is not drained for a sender without a ticket.
      response.setHeader("connection", "close");
      return sendRefusal(response, admitted);
    }
    const body = await readCapped(request, MAX_BYTES[admitted.kind]);
    if (body === undefined) response.setHeader("connection", "close");
    const result = await desk.check(admitted, body ?? "too-large");
    if ("error" in result) return sendRefusal(response, result);
    send(response, 200, result);
  }

  async function owner(request: IncomingMessage, response: ServerResponse, path: string) {
    if (!isOwner(request)) return send(response, 401, { error: "unauthorized" });
    if (request.method === "GET" && path === "/owner/counts")
      return send(response, 200, desk.counts());
    if (request.method === "GET" && path === "/owner/appeals")
      return send(response, 200, { appeals: desk.listAppeals() });
    const decide = OWNER_DECIDE.exec(path);
    if (request.method === "POST" && decide?.[1] !== undefined) {
      const decision = field(await readJson(request), "decision");
      if (decision !== "upheld" && decision !== "overturned")
        return send(response, 400, { error: "invalid-decision" });
      const decided = await desk.decideAppeal(decide[1], decision);
      return decided === undefined
        ? send(response, 404, { error: "not-found" })
        : send(response, 200, decided);
    }
    send(response, 404, { error: "not-found" });
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = new URL(request.url ?? "/", "http://desk").pathname;
    const method = request.method;
    if (method === "POST" && path === "/intake") return intake(request, response);
    if (path.startsWith("/owner/")) return owner(request, response, path);
    if (method === "POST" && path === "/appeals") {
      const appeal = await desk.appeal(field(await readJson(request), "appealToken"));
      return appeal === undefined
        ? send(response, 401, { error: "invalid-appeal" })
        : send(response, 201, appeal);
    }
    const appealId = ID.exec(path)?.[1];
    if (method === "GET" && appealId !== undefined) {
      const appeal = await desk.appealStatus(appealId, bearer(request));
      return appeal === undefined
        ? send(response, 404, { error: "not-found" })
        : send(response, 200, appeal);
    }
    if (method === "POST" && path === "/links") {
      const link = await desk.link(bearer(request));
      return link === undefined
        ? send(response, 401, { error: "invalid-request" })
        : send(response, 200, link);
    }
    if (method === "POST" && path === "/erase") {
      return (await desk.erase(bearer(request)))
        ? send(response, 200, { erased: true })
        : send(response, 401, { error: "invalid-request" });
    }
    send(response, 404, { error: "not-found" });
  }

  return createServer((request, response) => {
    route(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else send(response, 500, { error: "internal" });
    });
  });
}
