// How the two guest tools that take a file send it (issue 2228): with the player's own guest token,
// as any of their requests, so the world decides about the sender on the request that carries it.
import { type FileTools, UPLOAD } from "../mcp-file.js";
import type { GuestToolContext } from "./registry.js";
import { game, kind, object, text } from "./schema.js";
import { type SharedPlay, SharedRefusal } from "./shared-play.js";

export const SEND_SHARED = "shared_media_send";
export const SEND_PLAY = "play_media_send";
export const SEND_GAME = "game_media_send";

/** A call whose `upload` was no file in base64. */
export const missingFile = (): Response =>
  Response.json({ error: "invalid_file" }, { status: 400 });

const notice = (tool: string) =>
  ({
    type: "string",
    pattern: "^[0-9a-f]{64}$",
    description: `The \`version\` of the notice ${tool} shows, to say yes to it first.`,
  }) as const;

/** What each tool takes; `upload` holds the file, which is sent before the tool itself runs. */
export const SHARED_FILE = {
  agree: notice("`shared_media`"),
  kind: kind("photo", "sound"),
  token: text,
  upload: UPLOAD,
};
export const PLAY_FILE = { ...SHARED_FILE, agree: notice("`play_media`") };
export const GAME_FILE = {
  agree: notice("game_media"),
  kind: kind("photo", "sound"),
  upload: UPLOAD,
};

/** Sends an exchange's file to the private game its call names, else to the shared world. */
export const guestFileTools = (
  call: GuestToolContext["call"],
  play: () => SharedPlay,
): Pick<FileTools, "schemas" | "send"> => ({
  schemas: {
    [SEND_SHARED]: object(SHARED_FILE, ["agree"]),
    [SEND_PLAY]: object(PLAY_FILE, ["agree"]),
    [SEND_GAME]: object({ ...game, ...GAME_FILE }, ["agree"]),
  },
  send: ({ name, args }, file) =>
    name === SEND_GAME
      ? sendToGame(call, args as unknown as GameFile, file)
      : sendToWorld(play(), args as unknown as SharedFile, file),
});

interface SharedFile {
  readonly token: string;
  readonly kind: string;
  readonly agree?: string;
}
interface GameFile extends SharedFile {
  readonly gameId: string;
}

async function sendToGame(
  call: GuestToolContext["call"],
  sent: GameFile,
  file: ReadableStream<Uint8Array>,
): Promise<Response> {
  const { token, gameId, kind, agree } = sent;
  if (agree !== undefined) {
    const body = JSON.stringify({ version: 1, agree });
    const agreed = await call(`/${gameId}/media/consent`, token, { method: "POST", body });
    if (!agreed.ok) return agreed;
  }
  const query = new URLSearchParams({ version: "1", kind });
  const init = { method: "POST", body: file, duplex: "half" } as RequestInit;
  return call(`/${gameId}/media/send?${query}`, token, init);
}

export async function sendToWorld(
  shared: SharedPlay,
  sent: SharedFile,
  file: ReadableStream<Uint8Array>,
): Promise<Response> {
  const { token, kind, agree } = sent;
  try {
    const scope = await shared.scopeOf(token);
    if (agree !== undefined)
      await shared.required("runtime", "/v1/runtime/media/consent", token, {
        version: 1,
        ...scope,
        agree,
      });
    const query = new URLSearchParams({ version: "1", ...(scope as Record<string, string>), kind });
    return await shared.send("runtime", `/v1/runtime/media/send?${query}`, token, file);
  } catch (error) {
    if (!(error instanceof SharedRefusal)) throw error;
    return Response.json(error.body, { status: Number(error.body.status ?? 400) });
  }
}
