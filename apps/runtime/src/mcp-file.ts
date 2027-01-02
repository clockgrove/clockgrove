// The one tool argument that holds a file (issue 2228): `upload`, a photo or recording in base64. It
// is lifted out of the `/mcp` body as it arrives and handed on as bytes, so an exchange keeps its
// small limit, the world never holds a file whole, and whoever sends it is known before it is read.
// Written by hand: docs/adr/2026-12-24-mcp-file-argument-reader.md.
import { Buffer } from "node:buffer";
import {
  fromJsonSchema,
  isJSONRPCRequest,
  isSpecType,
  type JsonSchemaType,
} from "@modelcontextprotocol/server";
import { guestTools } from "./guest-tools/registry.js";
import { identifyPlayTool } from "./play-metrics.js";
import { MAX_SENT_BYTES } from "./player-media.js";

export class McpBodyTooLargeError extends Error {}

type Fields = Record<string, unknown>;

/** A `tools/call` as far as it is known when its file begins. */
export interface FileCall {
  readonly name: string;
  readonly args: Fields;
}

/** The tools of one `/mcp` that take a file. */
export interface FileTools {
  /** The input schema of each, by its name. */
  readonly schemas: Readonly<Record<string, JsonSchemaType>>;
  /**
   * Sends the file of a call whose arguments fit its tool's schema into the world as its caller, and
   * gives the world's answer.
   */
  send(call: FileCall, file: ReadableStream<Uint8Array>): Promise<Response>;
  /**
   * Whether the MCP SDK would run the tool `name`, with its `schema`, on `message`: the whole
   * exchange with an empty `upload`.
   */
  runs(message: string, name: string, schema: JsonSchemaType): Promise<boolean>;
}

/** An exchange's body without its file, and the world's answer to the file it carried. */
export interface McpExchange {
  readonly text: string;
  readonly byteLength: number;
  readonly sent?: Response;
}

export const UPLOAD = {
  type: "string",
  description:
    "The file's bytes in base64. Put it last: the world checks who is sending before it reads the file.",
} as const;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;

/**
 * The most base64 read of a call's file, dropped ones included: its kind's own limit. A kind the
 * world doesn't know has the smaller one.
 */
const mostRead = ({ args }: FileCall) =>
  Math.ceil(MAX_SENT_BYTES[args.kind === "photo" ? "photo" : "sound"] / 3) * 4;

/** The `tools/call` a body holds, by the MCP SDK's own schemas, when its arguments have an `upload`. */
function fileCall(body: unknown): FileCall | undefined {
  if (!isJSONRPCRequest(body) || !isSpecType.CallToolRequest(body)) return undefined;
  const { name, arguments: args } = body.params;
  // This is the common parse for guests and members, before even a file can be refused.
  if (
    typeof name === "string" &&
    name.startsWith("play_") &&
    guestTools.some((tool) => tool.names.includes(name))
  )
    identifyPlayTool(name, args);
  if (typeof args?.upload !== "string") return undefined;
  const { upload: _upload, ...rest } = args;
  return { name, args: rest };
}

const schemaOf = ({ schemas }: FileTools, { name }: FileCall) =>
  Object.hasOwn(schemas, name) ? schemas[name] : undefined;

/** Whether the arguments before a file are all its tool's own, by the tool's schema. */
const fits = async ({ args }: FileCall, schema: JsonSchemaType) =>
  !("issues" in (await fromJsonSchema(schema)["~standard"].validate({ ...args, upload: "" })));

/** A base64 string in a JSON body, decoded piece by piece; it throws on anything else. */
class Base64Text {
  private escaped = "";
  private held = "";

  /** The bytes `text` completes. The last four characters wait: they may be the padded end. */
  push(text: string): Uint8Array {
    const raw = this.escaped + text;
    // An escape cut in two waits for its other half.
    const cut = /\\(?:u[0-9a-f]{0,3})?$/iu.exec(raw)?.index ?? raw.length;
    this.escaped = raw.slice(cut);
    const part = raw.slice(0, cut);
    this.held += part.includes("\\") ? (JSON.parse(`"${part}"`) as string) : part;
    const keep = this.held.length % 4 || 4;
    const ready = this.held.slice(0, -keep);
    if (!/^[A-Za-z0-9+/]*$/u.test(ready)) throw new Error("not base64");
    this.held = this.held.slice(-keep);
    return Buffer.from(ready, "base64");
  }

  end(): Uint8Array {
    if (
      this.escaped ||
      !/^(?:[A-Za-z0-9+/]{2}(?:==|[A-Za-z0-9+/](?:=|[A-Za-z0-9+/]))?)?$/u.test(this.held)
    )
      throw new Error("not base64");
    return Buffer.from(this.held, "base64");
  }
}

// A byte reader caps even the last read. Leave EOF detection and any file tail to
// readMcpExchange after admission. A non-byte stream takes ordinary admission first.
export async function readMcpPrefix(body: ReadableStream<Uint8Array>, max: number) {
  const reader = body.getReader({ mode: "byob" });
  let buffer = new ArrayBuffer(max);
  let size = 0;
  try {
    while (size < max) {
      const { value, done } = await reader.read(new Uint8Array(buffer, size));
      if (!value) throw new Error("MCP body cancelled");
      buffer = value.buffer;
      if (done) break;
      size += value.byteLength;
    }
    return new Uint8Array(buffer, 0, size);
  } finally {
    reader.releaseLock();
  }
}

/** Identify the verified member's call before admission can refuse it.
 * For a streaming upload only its bounded header is available here. */
export function admissionCall(prefix: Uint8Array) {
  try {
    const call = JSON.parse(text(prefix));
    fileCall(call);
    return call;
  } catch {
    openFile(prefix);
    return undefined;
  }
}

const text = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

/** Where the file of a call opens in the start of its body, and what stands before it. */
function openFile(
  bytes: Uint8Array,
): { head: string; at: number; id: unknown; call: FileCall } | undefined {
  const closers: string[] = [];
  let opened = -1;
  // The last string, and then whether a colon followed it: what the next string is the value of.
  let last = "";
  let key = "";
  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index]!;
    if (opened >= 0) {
      if (byte === BACKSLASH) index++;
      else if (byte === QUOTE) {
        last = index - opened === 7 ? text(bytes.subarray(opened + 1, index)) : "";
        opened = -1;
      }
      continue;
    }
    if (byte === QUOTE) {
      // An argument is three objects deep: the message, its params and their arguments.
      if (key === "upload" && closers.join("") === "}}}") {
        const head = text(bytes.subarray(0, index));
        const partial = JSON.parse(`${head}""}}}`) as Fields;
        // The method and the tool must be known by now; `jsonrpc` and `id` may follow the file, as
        // the MCP SDK's own client writes them, and are checked before it ends.
        const call = fileCall({ jsonrpc: "2.0", id: 0, ...partial });
        return call && { head, at: index, id: partial.id, call };
      }
      opened = index;
      key = "";
    } else if (byte === 0x3a) key = last;
    else if (byte === 0x7b) closers.unshift("}");
    else if (byte === 0x5b) closers.unshift("]");
    else if (byte === 0x7d || byte === 0x5d) closers.shift();
    // Anything else but white space is a value of its own, or parts two of them.
    if (byte !== 0x3a && byte !== QUOTE && byte > 0x20) key = "";
  }
  return undefined;
}

const refusal = (id: unknown, status: number, message: string, data?: unknown) =>
  Response.json(
    {
      jsonrpc: "2.0",
      id: typeof id === "string" || typeof id === "number" ? id : null,
      error: { code: -32600, message, ...(data !== undefined && { data }) },
    },
    { status, headers: { "cache-control": "no-store" } },
  );

/** A call whose arguments before its file aren't those of its tool: nothing is asked or sent. */
const early = () =>
  Response.json(
    {
      error: "file_not_last",
      reason: "Put the file last, after who is sending it, where it goes and its kind.",
    },
    { status: 400 },
  );

/**
 * Reads one exchange of at most `max` bytes, the file it may carry apart. The file goes to `send` as
 * it arrives, and ends for `send` only once the rest of the message proved to be that same call and
 * one the MCP SDK runs: any other breaks the file off, so nothing of it is kept. A caller the world
 * doesn't know, or a file over its kind's limit, ends the exchange there with the world's refusal,
 * the rest unread. Throws when the body is too large or isn't text.
 */
export async function readMcpExchange(
  request: Pick<Request, "body">,
  max: number,
  tools: FileTools,
  prefix?: Uint8Array,
): Promise<McpExchange | Response> {
  const reader = request.body?.getReader();
  if (!reader) return { text: "", byteLength: 0 };
  const cancel = () => reader.cancel().catch(() => undefined);
  /** Reads until the body ends (true) or passes `limit` bytes. */
  const fill = async (chunks: Uint8Array[], limit: number) => {
    let size = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    while (size <= limit) {
      const { value, done } = await reader.read();
      if (done) return true;
      size += value.length;
      chunks.push(value);
    }
    return false;
  };

  const chunks: Uint8Array[] = prefix ? [prefix] : [];
  if (await fill(chunks, max)) {
    const whole = Buffer.concat(chunks);
    const body = text(whole);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      // Malformed JSON is the caller's to refuse.
    }
    const call = fileCall(parsed);
    const schema = call && schemaOf(tools, call);
    if (call === undefined || schema === undefined) return { text: body, byteLength: whole.length };
    // Small enough to be here whole: sent the same way.
    const { params } = parsed as { params: { arguments: Fields } };
    const { upload } = params.arguments;
    params.arguments.upload = "";
    const file = new Base64Text();
    let bytes: Uint8Array;
    try {
      bytes = Buffer.concat([file.push(JSON.stringify(upload).slice(1, -1)), file.end()]);
    } catch {
      return { text: body, byteLength: whole.length };
    }
    const message = JSON.stringify(parsed);
    // The SDK says itself what is wrong with a call it doesn't run.
    if (!(await tools.runs(message, call.name, schema)))
      return { text: message, byteLength: whole.length };
    const sent = await tools.send(call, new Blob([bytes as Uint8Array<ArrayBuffer>]).stream());
    return { text: message, byteLength: max, sent };
  }

  // Over the limit: only a file that began within it may be the reason. Where it ends, or how the
  // body was cut into chunks, makes no difference.
  const start = Buffer.concat(chunks);
  let open: ReturnType<typeof openFile>;
  try {
    open = openFile(start.subarray(0, max));
  } catch {
    // Not JSON, or not text, before the file.
  }
  const schema = open && schemaOf(tools, open.call);
  if (open === undefined || schema === undefined) {
    await cancel();
    throw new McpBodyTooLargeError("request too large");
  }
  const { head, call, id } = open;

  const decoder = new Base64Text();
  let next: Uint8Array | undefined = start.subarray(open.at + 1);
  let tail: Uint8Array | undefined;
  let read = 0;
  let invalid: "invalid_file" | "invalid_request_body" | "request_too_large" | undefined;
  /** The next of the file's base64, counted; `tail` is what follows its closing quote. */
  const piece = async (): Promise<Uint8Array> => {
    const first = next;
    next = undefined;
    const bytes = first ?? (await reader.read()).value;
    if (bytes === undefined) throw new Error("the body ended inside the file");
    const close = bytes.indexOf(QUOTE);
    if (close >= 0) tail = bytes.subarray(close + 1);
    const part = close < 0 ? bytes : bytes.subarray(0, close);
    read += part.length;
    return part;
  };
  /** The message without its file, once the file has ended and the rest is read. */
  const message = async (): Promise<string> => {
    const rest = [tail!];
    if (!(await fill(rest, max)))
      throw new McpBodyTooLargeError("the message goes on after its file");
    return `${head}""${text(Buffer.concat(rest))}`;
  };
  let body: string | undefined;
  /** Reads the rest and refuses any message but the call the file was sent for. */
  const complete = async () => {
    invalid = "invalid_request_body";
    body = await message();
    const parsed = JSON.parse(body) as { params: { arguments: Fields } };
    const same = JSON.stringify(fileCall(parsed)) === JSON.stringify(call);
    if (!same || parsed.params.arguments.upload !== "") throw new Error("not the call it began as");
    if (!(await tools.runs(body, call.name, schema))) throw new Error("not a call the SDK runs");
    invalid = undefined;
  };
  let unwanted = false;
  let reading: Promise<unknown> = Promise.resolve();
  const file = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const read = (async () => {
          for (;;) {
            const bytes = decoder.push(Buffer.from(await piece()).toString("latin1"));
            const last = tail === undefined ? undefined : decoder.end();
            if (unwanted) return;
            if (tail !== undefined) await complete();
            if (bytes.length) controller.enqueue(bytes);
            if (last?.length) controller.enqueue(last);
            if (tail !== undefined) return controller.close();
            if (bytes.length) return;
          }
        })();
        reading = read.catch((error) => {
          if (error instanceof McpBodyTooLargeError) invalid = "request_too_large";
          else invalid ??= "invalid_file";
        });
        await read;
      },
      cancel() {
        unwanted = true;
      },
    },
    { highWaterMark: 0 },
  );
  const sent = (await fits(call, schema)) ? await tools.send(call, file) : early();
  // A piece the world had asked for when it answered is let in first.
  await reading;
  if (invalid !== undefined) {
    await cancel();
    if (invalid === "request_too_large") throw new McpBodyTooLargeError(invalid);
    return refusal(id, 400, invalid);
  }
  // Refused for a reason the app can show before all of it was read: the rest is dropped, so that
  // the app gets the reason as its tool's answer, but never more than a file of its kind may hold.
  const ends = sent.status === 401 || sent.status === 413;
  const most = mostRead(call);
  while (!ends && tail === undefined && read <= most) await piece();
  // Its end may have come in the very chunk that took it over: it is over all the same.
  if (tail === undefined || (!sent.ok && read > most)) {
    await cancel();
    const refused = (await sent.json().catch(() => undefined)) as Fields | undefined;
    return refusal(
      id,
      sent.ok ? 413 : sent.status,
      String(refused?.error ?? "file_refused"),
      refused,
    );
  }
  try {
    body ??= await message();
  } catch (error) {
    await cancel();
    throw error;
  }
  return { text: body, byteLength: max, sent };
}
