// The desk's HTTP face. Answers are JSON, but for a kept file sent to its world; no answer ever echoes the bytes or words of a refused file.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebStream } from "node:stream/web";
import { notebookBoard } from "@clockgrove/media-factory/picture/board.js";
import type {
  Paintings,
  Pictures,
  Sounds,
  WhyStrips,
} from "@clockgrove/media-factory/picture/index.js";
import { png } from "@clockgrove/media-factory/picture/paint.js";
import { pendingRadio } from "@clockgrove/media-factory/radio/pending.js";
import type { Radio } from "@clockgrove/media-factory/radio/play.js";
import { REFUSAL_STATUS, type Refusal } from "@clockgrove/media-factory/refusals.js";
import { type Desk, MAX_BYTES, type PassHolder } from "./desk.js";

const JSON_LIMIT = 16 * 1024;
/** Decision: a picture request holds two answers of a busy place, each far under 100 KiB. */
export const PICTURE_JSON_LIMIT = 256 * 1024;
/** Decision: a strip request holds up to seven answers (six panels and the one before). */
export const STRIP_JSON_LIMIT = 1024 * 1024;
const ID = /^\/appeals\/([0-9a-f-]{36})$/;
const OWNER_ITEM = /^\/owner\/items\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const ITEM_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** Decision: a world compares at most 50 items a request, each a few store reads, to end in time. */
export const MAX_COMPARED = 50;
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

/**
 * Reads the body up to `cap` bytes; undefined once it grows past the cap (read bytes zeroed).
 * Rejects when the sender disconnects first or `signal` aborts.
 */
function readCapped(
  request: IncomingMessage,
  cap: number,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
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
      request.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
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
    const onClose = () => onError(new Error("The sender disconnected"));
    const onAbort = () => onError(new Error("The deadline passed before the file arrived"));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    request.on("data", onData);
    request.on("end", onEnd);
    request.on("error", onError);
    request.on("close", onClose);
  });
}

async function readJson(
  request: IncomingMessage,
  cap = JSON_LIMIT,
): Promise<Record<string, unknown> | undefined> {
  const bytes = await readCapped(request, cap);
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

/** The parts of the desk an owner turns on separately. */
export const DESK_PARTS = ["pictures", "uploads", "making"] as const;
export type DeskPart = (typeof DESK_PARTS)[number];

/** An owner token shorter than this is refused: it guards the counts and appeal decisions. */
export const MIN_OWNER_TOKEN_LENGTH = 16;

/** The part a route belongs to; the owner's counts, the budget and the author's files to no one part. */
function partOf(method: string | undefined, path: string): DeskPart | undefined {
  // Sounds are mixed, free, from the look file, as pictures are drawn from it.
  if (method === "POST" && (path === "/pictures" || path === "/sounds")) return "pictures";
  if (method === "POST" && ["/paintings", "/strips", "/why-strips"].includes(path)) return "making";
  // A radio play speaks through paid models; a place's sound may need one made.
  if (method === "POST" && (path === "/radio" || path === "/ambience")) return "making";
  if (["/intake", "/intake/answer", "/file", "/erase", "/items/missing"].includes(path))
    return "uploads";
  if (OWNER_ITEM.test(path)) return "uploads";
  if (path === "/appeals" || ID.test(path)) return "uploads";
  if (path === "/owner/appeals" || OWNER_DECIDE.test(path)) return "uploads";
  return undefined;
}

export function createDeskServer(
  desk: Desk,
  options: {
    readonly ownerToken: string;
    readonly pictures?: Pictures;
    readonly paintings?: Paintings;
    readonly whyStrips?: WhyStrips;
    readonly sounds?: Sounds;
    readonly radio?: Radio;
    /** The parts that are on; all of them unless named. */
    readonly parts?: ReadonlySet<DeskPart>;
  },
): Server {
  if (
    typeof options.ownerToken !== "string" ||
    options.ownerToken.trim().length < MIN_OWNER_TOKEN_LENGTH
  )
    throw new Error(`The owner token must be at least ${MIN_OWNER_TOKEN_LENGTH} characters`);
  const pending = pendingRadio();
  const ownerDigest = digest(options.ownerToken);
  const isOwner = (request: IncomingMessage) => {
    const presented = bearer(request);
    return presented !== "" && timingSafeEqual(digest(presented), ownerDigest);
  };

  const parts = options.parts ?? new Set(DESK_PARTS);
  // A part that is off says so plainly, and reads nothing the sender sent.
  const off = (response: ServerResponse, part: DeskPart) => {
    response.setHeader("connection", "close");
    send(response, 503, { error: "media-part-off", part });
  };

  async function intake(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const admitted = await desk.admit(bearer(request));
    if ("error" in admitted) {
      // The unread body is not drained for a sender without the world's request.
      response.setHeader("connection", "close");
      return sendRefusal(response, admitted);
    }
    // The admission holds one of the desk's slots while the body arrives, so no more than its
    // bound of files is ever buffered; a disconnect or the deadline gives the slot back.
    let body: Uint8Array | undefined;
    try {
      body = await readCapped(request, MAX_BYTES[admitted.kind], admitted.signal);
    } catch (error) {
      desk.release(admitted);
      if (!admitted.signal.aborted) throw error;
      response.setHeader("connection", "close");
      // Expired: the desk answers `timeout` and counts it.
      const expired = await desk.check(admitted, "too-large");
      return "error" in expired ? sendRefusal(response, expired) : send(response, 200, expired);
    }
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
    const item = OWNER_ITEM.exec(path)?.[1];
    if (request.method === "DELETE" && item !== undefined) {
      const removed = await desk.removeItem(item);
      return removed === undefined
        ? send(response, 404, { error: "not-found" })
        : send(response, 200, { erased: true, told: removed.told });
    }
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

  // Draws only from the answers the caller sends and the world's own look file, and only for the
  // holder of the world's pass allowing a picture while the budget lasts; a refusal reads no body.
  async function holder(
    request: IncomingMessage,
    response: ServerResponse,
    kind: "picture" | "ambient_sound" | "comic_strip" | "voice" = "picture",
  ) {
    const may = await desk.mayMake(bearer(request), kind);
    if (typeof may !== "string") return may;
    response.setHeader("connection", "close");
    if (may === "budget-spent") send(response, 402, { error: "media-budget-spent" });
    else send(response, 403, { error: "media-not-allowed" });
    return undefined;
  }

  // A private game's signed subject names both ids. Check every input used to make the
  // result, including context from a previous turn, before calling a maker or reading its cache.
  async function turnBody(
    request: IncomingMessage,
    response: ServerResponse,
    pass: PassHolder,
    source: "answer" | "panels" | "chain" = "answer",
  ) {
    const body = await readJson(
      request,
      source === "panels" ? STRIP_JSON_LIMIT : PICTURE_JSON_LIMIT,
    );
    if (!body) {
      response.setHeader("connection", "close");
      send(response, 400, { error: source === "chain" ? "invalid-chain" : "invalid-answer" });
      return;
    }
    if (pass.holder.startsWith("game:")) {
      const [, game, player] = /^game:([^:]+):([^:]+)$/u.exec(pass.holder) ?? [];
      const matches = (turn: unknown) =>
        !!game &&
        !!player &&
        typeof turn === "object" &&
        turn !== null &&
        "gameId" in turn &&
        turn.gameId === game &&
        "guestId" in turn &&
        turn.guestId === player;
      const own =
        source === "panels"
          ? Array.isArray(body.panels) && body.panels.every(matches)
          : matches(body[source]);
      if (
        !own ||
        body.world !== undefined ||
        (body.before !== undefined && !matches(body.before))
      ) {
        send(response, 403, { error: "media-not-allowed" });
        return;
      }
    }
    return body;
  }

  async function picture(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const pictures = options.pictures;
    if (pictures === undefined) return send(response, 404, { error: "not-found" });
    const passHolder = await holder(request, response);
    if (!passHolder) return;
    const body = await turnBody(request, response, passHolder);
    if (!body) return;
    if ("notebook" in body) {
      if (passHolder.holder.startsWith("game:"))
        return send(response, 403, { error: "media-not-allowed" });
      const board = notebookBoard(body, pictures.look);
      if (!board) return send(response, 400, { error: "invalid-answer" });
      return send(response, 200, { type: "image/svg+xml", ...board });
    }
    const made = pictures.picture(body.answer, body.before, body.seen);
    if (made === "invalid") return send(response, 400, { error: "invalid-answer" });
    if (made === "nothing") return send(response, 422, { error: "nothing-to-show" });
    if (body.format === "png") {
      const bytes = await png({ bytes: Buffer.from(made.svg), type: "image/svg+xml" });
      return send(response, 200, {
        type: "image/png",
        image: Buffer.from(bytes).toString("base64"),
        alt: made.alt,
        view: made.view,
      });
    }
    send(response, 200, { type: "image/svg+xml", svg: made.svg, alt: made.alt, view: made.view });
  }

  // A painting or a strip: as a picture, and dropped once the caller goes or asks again.
  async function painting(request: IncomingMessage, response: ServerResponse, strip: boolean) {
    const paintings = options.paintings;
    if (paintings === undefined) return send(response, 404, { error: "not-found" });
    const passHolder = await holder(request, response);
    if (passHolder === undefined) return;
    const body = await turnBody(request, response, passHolder, strip ? "panels" : "answer");
    if (!body) return;
    const gone = new AbortController();
    response.on("close", () => gone.abort());
    const made = strip
      ? await paintings.strip(passHolder, { panels: body.panels, before: body.before }, gone.signal)
      : await paintings.paint(
          passHolder,
          { answer: body.answer, before: body.before, seen: body.seen, asked: body.asked },
          gone.signal,
        );
    if (made === "invalid") return send(response, 400, { error: "invalid-answer" });
    if (made === "nothing") return send(response, 422, { error: "nothing-to-show" });
    if (made === "superseded") return send(response, 409, { error: "superseded" });
    send(response, 200, made);
  }

  // The chain behind a thing as one strip, or in words when no strip passed its check; dropped once
  // the caller goes or asks again.
  async function whyStrip(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const strips = options.whyStrips;
    if (strips === undefined) return send(response, 404, { error: "not-found" });
    const passHolder = await holder(request, response, "comic_strip");
    if (passHolder === undefined) return;
    const body = await turnBody(request, response, passHolder, "chain");
    if (!body) return;
    const gone = new AbortController();
    response.on("close", () => gone.abort());
    const made = await strips.strip(passHolder, body.chain, gone.signal);
    if (made === "invalid") return send(response, 400, { error: "invalid-chain" });
    if (made === "superseded") return send(response, 409, { error: "superseded" });
    send(response, 200, made);
  }

  // Mixes only from the answers the caller sends and the world's own look file, for the holder of
  // the world's pass allowing ambient sound while the budget lasts; a world with no sounds sends none.
  async function sound(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const sounds = options.sounds;
    if (sounds === undefined) return send(response, 404, { error: "no-sounds" });
    const passHolder = await holder(request, response, "ambient_sound");
    if (!passHolder) return;
    const body = await turnBody(request, response, passHolder);
    if (!body) return;
    const made = await sounds.clip(body.answer, body.before, body.seen);
    if (made === "invalid") return send(response, 400, { error: "invalid-answer" });
    if (made === "nothing") return send(response, 422, { error: "nothing-to-show" });
    if (made === "busy") return send(response, 429, { error: "busy" });
    send(response, 200, {
      type: made.type,
      audio: Buffer.from(made.bytes).toString("base64"),
      transcript: made.transcript,
      view: made.view,
    });
  }

  // A turn as a radio play for the holder of a pass naming `voice`, or the place's sound alone for
  // one naming `ambient_sound`; a world whose look file gives no `radio` has neither.
  async function radio(request: IncomingMessage, response: ServerResponse, alone: boolean) {
    const plays = options.radio;
    if (plays === undefined) return send(response, 404, { error: "no-radio" });
    const passHolder = await holder(request, response, alone ? "ambient_sound" : "voice");
    if (passHolder === undefined) return;
    const body = await turnBody(request, response, passHolder);
    if (!body) return;
    const gone = new AbortController();
    response.on("close", () => gone.abort());
    const asked = { answer: body.answer, world: body.world, before: body.before };
    if (
      !alone &&
      ((body.defer === true && body.world !== undefined) || typeof body.clip === "string")
    ) {
      const result =
        typeof body.clip === "string"
          ? pending.collect(passHolder, body.clip)
          : await pending.start(plays, passHolder, asked);
      return send(response, result.status, result.body);
    }
    const made =
      alone && body.memory !== undefined
        ? Object.keys(body).length === 1
          ? await plays.memory(body.memory, gone.signal)
          : "invalid"
        : alone
          ? await plays.ambience(asked, gone.signal)
          : await plays.play(passHolder, asked, gone.signal);
    if (made === "invalid") return send(response, 400, { error: "invalid-answer" });
    if (made === "nothing") return send(response, 422, { error: "nothing-to-show" });
    send(response, 200, made);
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = new URL(request.url ?? "/", "http://desk").pathname;
    const method = request.method;
    const part = partOf(method, path);
    if (part !== undefined && !parts.has(part)) return off(response, part);
    if (method === "POST" && path === "/intake") return intake(request, response);
    if (method === "POST" && path === "/intake/answer") {
      const answer = await desk.answer(bearer(request));
      return answer === undefined
        ? send(response, 401, { error: "invalid-request" })
        : send(response, 200, answer);
    }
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
    if (method === "POST" && (path === "/file" || path === "/asset")) {
      const token = bearer(request);
      const file = await (path === "/file" ? desk.file(token) : desk.asset(token));
      if (file === undefined) return send(response, 401, { error: "invalid-request" });
      if (file === "not-found") return send(response, 404, { error: "not-found" });
      response.writeHead(200, {
        "content-type": file.contentType,
        "content-length": file.size,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      });
      // A read that fails, or a world that goes, cuts the answer short of its length.
      return pipeline(Readable.fromWeb(file.bytes as WebStream), response);
    }
    if (method === "POST" && path === "/pictures") return picture(request, response);
    if (method === "POST" && path === "/paintings") return painting(request, response, false);
    if (method === "POST" && path === "/strips") return painting(request, response, true);
    if (method === "POST" && path === "/why-strips") return whyStrip(request, response);
    if (method === "POST" && path === "/sounds") return sound(request, response);
    if (method === "POST" && path === "/radio") return radio(request, response, false);
    if (method === "POST" && path === "/ambience") return radio(request, response, true);
    if (method === "POST" && path === "/budget") {
      const budget = await desk.budget(bearer(request));
      return budget === undefined
        ? send(response, 401, { error: "invalid-request" })
        : send(response, 200, budget);
    }
    if (method === "POST" && path === "/erase") {
      return (await desk.erase(bearer(request)))
        ? send(response, 200, { erased: true })
        : send(response, 401, { error: "invalid-request" });
    }
    if (method === "POST" && path === "/items/missing") {
      const body = await readJson(request);
      if (body?.inventory === true) {
        const inventory = await desk.inventory(bearer(request), MAX_COMPARED);
        return inventory === undefined
          ? send(response, 401, { error: "invalid-request" })
          : send(response, 200, { inventory });
      }
      const items = body?.items;
      if (
        !Array.isArray(items) ||
        items.length > MAX_COMPARED ||
        !items.every((item) => typeof item === "string" && ITEM_ID.test(item))
      )
        return send(response, 400, { error: "invalid-items" });
      const missing = await desk.missing(bearer(request), items);
      return missing === undefined
        ? send(response, 401, { error: "invalid-request" })
        : send(response, 200, { missing });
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
