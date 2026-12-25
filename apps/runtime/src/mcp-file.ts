// The one tool argument that holds a file (issue 2228): `upload`, a photo or recording in base64. It
// is lifted out of the `/mcp` body as it arrives and handed on as bytes, so an exchange keeps its
// small limit, the world never holds a file whole, and whoever sends it is known before it is read.
// Written by hand: docs/adr/2026-12-24-mcp-file-argument-reader.md.
import { Buffer } from "node:buffer";
import { MAX_SENT_BYTES } from "./media-desk.js";

type Fields = Record<string, unknown>;

/** A tool call as far as it is known when its file begins; `name` may still be to come. */
export interface FileCall {
  readonly name: string | undefined;
  readonly args: Fields;
}

/**
 * Sends the call's file into the world as its caller and gives the world's answer; undefined when the
 * call names no tool that takes a file.
 */
export type FileSender = (
  call: FileCall,
  file: ReadableStream<Uint8Array>,
) => Promise<Response> | undefined;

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

// The largest permitted file in base64: the most that is read, and dropped, of a file the world
// refused for a reason the app can show.
const MAX_DRAINED = Math.ceil(MAX_SENT_BYTES.photo / 3) * 4;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;

const fields = (value: unknown): Fields | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : undefined;

/** The call a body holds, when its arguments have an `upload`. */
function fileCall(body: unknown): FileCall | undefined {
  const input = fields(body);
  const params = input?.method === "tools/call" || input?.method === undefined ? input?.params : {};
  const call = fields(params);
  const args = fields(call?.arguments);
  if (typeof args?.upload !== "string") return undefined;
  const { upload: _upload, ...rest } = args;
  return { name: typeof call?.name === "string" ? call.name : undefined, args: rest };
}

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

/** Where `bytes` ends inside a string: the index of its opening quote, and what closes the rest. */
function openString(bytes: Uint8Array): { at: number; closers: string } | undefined {
  const closers: string[] = [];
  let at = -1;
  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index];
    if (at >= 0) {
      if (byte === BACKSLASH) index++;
      else if (byte === QUOTE) at = -1;
    } else if (byte === QUOTE) at = index;
    else if (byte === 0x7b) closers.unshift("}");
    else if (byte === 0x5b) closers.unshift("]");
    else if (byte === 0x7d || byte === 0x5d) closers.shift();
  }
  return at < 0 ? undefined : { at, closers: closers.join("") };
}

const text = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

const refusal = (id: unknown, status: number, message: string, data?: unknown) =>
  Response.json(
    {
      jsonrpc: "2.0",
      id: typeof id === "string" || typeof id === "number" ? id : null,
      error: { code: -32600, message, ...(data !== undefined && { data }) },
    },
    { status, headers: { "cache-control": "no-store" } },
  );

/**
 * Reads one exchange of at most `max` bytes, the file it may carry apart. The file goes to `send` as
 * it arrives. A caller the world doesn't know, or a file over its limit, ends the exchange there with
 * the world's refusal, the rest unread. Throws when the body is too large or isn't text.
 */
export async function readMcpExchange(
  request: Pick<Request, "body">,
  max: number,
  send: FileSender,
): Promise<McpExchange | Response> {
  const reader = request.body?.getReader();
  if (!reader) return { text: "", byteLength: 0 };
  const tooLarge = async () => {
    await reader.cancel().catch(() => undefined);
    return new Error("request too large");
  };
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

  const chunks: Uint8Array[] = [];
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
    if (call === undefined) return { text: body, byteLength: whole.length };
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
    const sent = await send(call, new Blob([bytes as Uint8Array<ArrayBuffer>]).stream());
    return sent === undefined
      ? { text: body, byteLength: whole.length }
      : { text: JSON.stringify(parsed), byteLength: max, sent };
  }

  // Over the limit: only a file may still be arriving, in an argument that began before it.
  const start = Buffer.concat(chunks);
  const open = openString(start);
  if (open === undefined) throw await tooLarge();
  const head = text(start.subarray(0, open.at));
  let partial: unknown;
  try {
    partial = JSON.parse(`${head}""${open.closers}`);
  } catch {
    throw await tooLarge();
  }
  const call = fileCall(partial);
  if (call === undefined || !/"upload"\s*:\s*$/u.test(head)) throw await tooLarge();

  const decoder = new Base64Text();
  let next: Uint8Array | undefined = start.subarray(open.at + 1);
  let tail: Uint8Array | undefined;
  let invalid = false;
  /** The next piece of the file still in base64; `tail` is what follows its closing quote. */
  const piece = async (): Promise<string> => {
    const first = next;
    next = undefined;
    const bytes = first ?? (await reader.read()).value;
    if (bytes === undefined) throw new Error("the body ended inside the file");
    const close = bytes.indexOf(QUOTE);
    if (close >= 0) tail = bytes.subarray(close + 1);
    return Buffer.from(close < 0 ? bytes : bytes.subarray(0, close)).toString("latin1");
  };
  let unwanted = false;
  let reading: Promise<unknown> = Promise.resolve();
  const file = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const read = (async () => {
          for (;;) {
            const bytes = decoder.push(await piece());
            const last = tail === undefined ? undefined : decoder.end();
            if (unwanted) return;
            if (bytes.length) controller.enqueue(bytes);
            if (last?.length) controller.enqueue(last);
            if (tail !== undefined) return controller.close();
            if (bytes.length) return;
          }
        })();
        reading = read.catch(() => {
          invalid = true;
        });
        await read;
      },
      cancel() {
        unwanted = true;
      },
    },
    { highWaterMark: 0 },
  );
  const { id } = partial as Fields;
  const answered = send(call, file);
  if (answered === undefined) throw await tooLarge();
  const sent = await answered;
  // A piece the world had asked for when it answered is let in first.
  await reading;
  if (invalid) {
    await tooLarge();
    return refusal(id, 400, "invalid_file");
  }
  if (tail === undefined && (sent.status === 401 || sent.status === 413)) {
    await tooLarge();
    const refused = (await sent.json().catch(() => undefined)) as Fields | undefined;
    return refusal(id, sent.status, String(refused?.error ?? "file_refused"), refused);
  }
  // Refused for another reason before all of it was read: the rest is dropped, so that the app gets
  // the reason as its tool's answer.
  for (let dropped = 0; tail === undefined; )
    if ((dropped += (await piece()).length) > MAX_DRAINED) throw await tooLarge();
  const rest = [tail];
  if (!(await fill(rest, max))) throw await tooLarge();
  return { text: `${head}""${text(Buffer.concat(rest))}`, byteLength: max, sent };
}
