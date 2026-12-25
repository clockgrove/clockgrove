// A signed-in member's photos and recordings over `/mcp` (issue 2228): an app that speaks only
// through its host's connection sends a file as the member that connection is signed in as.
import { fromJsonSchema, type JsonSchemaType, type McpServer } from "@modelcontextprotocol/server";
import { appOnly, kind, message, object, text } from "./guest-tools/schema.js";
import { isKind, missingFile } from "./guest-tools/send-file.js";
import { type FileSender, UPLOAD } from "./mcp-file.js";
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

/** Sends an exchange's file into the world its call names, as the signed-in member. */
export const sendMemberFile =
  (
    application: WorldMcpReadApplication,
    credential: string,
    charge: () => Promise<void>,
  ): FileSender =>
  ({ name, args }, file) => {
    if (name !== SEND) return undefined;
    return (async () => {
      const { scope, kind, agree, ...unknown } = args;
      const place = message(scope);
      if (place === undefined || !isKind(kind) || Object.keys(unknown).length > 0)
        return Response.json(
          { error: "file_not_last", reason: "Put the file last, after its scope and kind." },
          { status: 400 },
        );
      await charge();
      if (agree !== undefined) {
        const said = { ...place, agree };
        const agreed = await ask(application, credential, "consent", said);
        if (!agreed.ok) return agreed;
      }
      const query = new URLSearchParams({ version: "1", kind });
      for (const [key, value] of Object.entries(place)) query.set(key, String(value));
      return ask(application, credential, `send?${query}`, file);
    })();
  };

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
        annotations: { readOnlyHint: name === "media_status" },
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
    "Says where a file you sent stands: `upload.state`, and once it `passed`, `upload.item` with its `words`. Then `command_submit` with `visitor.bring` and that item brings it into the world.",
    object({ scope, uploadId: { type: "string", pattern: "^[0-9a-f-]{36}$" } }),
    asks("collect"),
  );
  tool(
    SEND,
    "Sends one photo (`kind: photo`, at most 25 MiB) or recording (`kind: sound`, at most 10 MiB) the player chose into a world, and answers where it stands, as `media_collect` does. For the player's app, which holds the file. Before the first one, show the player the `notice` from `media_status` and, only when they say yes to it, pass its `version` as `agree`.",
    {
      ...(object({ agree, kind: kind("photo", "sound"), scope, upload: UPLOAD }) as object),
      required: ["kind", "scope", "upload"],
    } as JsonSchemaType,
    () => sent ?? missingFile(),
    true,
  );
}
