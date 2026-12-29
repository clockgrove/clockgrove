// A signed-in member's photos and recordings over `/mcp` (issue 2228): an app that speaks only
// through its host's connection sends a file as the member that connection is signed in as.
import { fromJsonSchema, type JsonSchemaType, type McpServer } from "@modelcontextprotocol/server";
import { appOnly, FILE_WORDS, kind, message, object, text } from "./guest-tools/schema.js";
import { missingFile, PLAY_FILE, SEND_PLAY, sendToWorld } from "./guest-tools/send-file.js";
import type { SharedPlay } from "./guest-tools/shared-play.js";
import { type FileTools, UPLOAD } from "./mcp-file.js";
import type { WorldMcpReadApplication } from "./world-mcp-reads.js";

const SEND = "media_send";
const scope = object({ tenantId: text, worldId: text, timelineId: text, spaceId: text });
const agree = {
  type: "string",
  pattern: "^[0-9a-f]{64}$",
  description: "The `version` of the notice `media_status` shows, to say yes to it first.",
} as const;

const ask = (
  application: WorldMcpReadApplication,
  credential: string,
  route: string,
  body: Record<string, unknown> | ReadableStream<Uint8Array>,
) => {
  const file = body instanceof ReadableStream;
  return application.fetch(
    new Request(`https://world-mcp.internal/v1/runtime/media/${route}`, {
      method: "POST",
      headers: {
        "content-type": file ? "application/octet-stream" : "application/json",
        authorization: `Bearer ${credential}`,
      },
      body: file ? body : JSON.stringify({ version: 1, ...body }),
      ...(file && { duplex: "half" }),
    } as RequestInit),
  );
};

const fileSchema = object({ agree, kind: kind("photo", "sound"), scope, upload: UPLOAD }, [
  "agree",
]);

/** Sends an exchange's file into the world its call names, as the signed-in member. */
export const memberFileTools = (
  application: WorldMcpReadApplication,
  credential: string,
  charge: () => Promise<void>,
  play?: SharedPlay,
  playOnly = false,
): Pick<FileTools, "schemas" | "send"> => ({
  schemas: {
    ...(!playOnly && { [SEND]: fileSchema }),
    ...(play && { [SEND_PLAY]: object(PLAY_FILE, ["agree"]) }),
  },
  async send({ name, args }, file) {
    const { scope, kind, agree } = args as {
      scope: Record<string, string>;
      kind: string;
      agree?: string;
    };
    await charge();
    if (name === SEND_PLAY && play)
      return sendToWorld(play, { token: String(args.token), kind, ...(agree && { agree }) }, file);
    if (agree !== undefined) {
      const agreed = await ask(application, credential, "consent", { ...scope, agree });
      if (!agreed.ok) return agreed;
    }
    const query = new URLSearchParams({ version: "1", kind, ...scope });
    return ask(application, credential, `send?${query}`, file);
  },
});

export function registerMediaTools(
  server: McpServer,
  exchange: {
    readonly application: WorldMcpReadApplication;
    readonly credential: string;
    readonly fail: (text: string) => void;
    readonly sent: Response | undefined;
  },
): void {
  const { application, credential, fail, sent } = exchange;
  const tool = (
    name: string,
    description: string,
    inputSchema: JsonSchemaType,
    run: (args: Record<string, unknown>) => Response | Promise<Response>,
    hidden = false,
  ) =>
    server.registerTool(
      name,
      {
        description,
        inputSchema: fromJsonSchema(inputSchema),
        annotations: { readOnlyHint: name === "media_status" || name === "media_appeal_status" },
        ...(hidden && { _meta: appOnly }),
      },
      async (args) => {
        const response = await run(args as Record<string, unknown>);
        const body = message(await response.json().catch(() => undefined)) ?? {};
        const { ok, status } = response;
        const text = JSON.stringify(ok ? { ok, status, value: body } : { ok, status, ...body });
        if (!ok) fail(text);
        return { content: [{ type: "text", text }], ...(!ok && { isError: true }) };
      },
    );
  const asks = (route: string) => (args: Record<string, unknown>) => {
    const { scope: place, ...rest } = args;
    return ask(application, credential, route, { ...message(place), ...rest });
  };
  tool(
    "media_status",
    "What you are bringing into a world, and what will happen to it: `notice`, whether you `agreed` to it, and `uploads`, what you sent lately, each `checking`, `passed` (with its `item`), `refused` (with the `reason`) or `unchecked`. Only you see your uploads.",
    object({ scope }),
    asks("status"),
  );
  tool(
    "media_collect",
    "Says where a file you sent stands: `upload.state`, and once it `passed`, `upload.item` with its `words`. Then `command_submit` with `visitor.bring` and that item brings it into the world." +
      FILE_WORDS,
    object({ scope, uploadId: { type: "string", pattern: "^[0-9a-f-]{36}$" } }),
    asks("collect"),
  );
  const appeal = object({ scope, appealToken: { type: "string", pattern: "^[0-9a-f-]{36}$" } });
  tool(
    "media_appeal",
    "Appeal your own refused recording using the appealToken returned by media_send.",
    appeal,
    asks("appeal"),
  );
  tool(
    "media_appeal_status",
    "Read your appeal's status (open, upheld or overturned).",
    appeal,
    asks("appeal-status"),
  );
  tool(
    SEND,
    "Sends one photo (`kind: photo`, at most 25 MiB) or recording (`kind: sound`, at most 10 MiB) the player chose into a world, and answers where it stands, as `media_collect` does. For the player's app, which holds the file. Before the first one, show the player the `notice` from `media_status` and, only when they say yes to it, pass its `version` as `agree`." +
      FILE_WORDS,
    fileSchema,
    () => sent ?? missingFile(),
    true,
  );
}
