import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import { firstMoves, observation } from "./first-moves.js";
import { answerStatelessMcp, boundedWorldMcpBody } from "./world-mcp-server.js";

export const GUEST_MCP_TOOLS = [
  "start_game",
  "look",
  "act",
  "view_state",
  "view_act",
  "view_perceptions",
] as const;
const appOnly = { ui: { visibility: ["app"] } };

export interface GuestMcp {
  /** Serves one `/v1/private-games*` request on this world. */
  readonly games: (request: Request) => Promise<Response>;
  readonly ownOrigin: string;
  /** The browser origins the deployment names (`CLIENT_ORIGINS`), admitted besides its own. */
  readonly clientOrigins?: ReadonlySet<string>;
}

const text = { type: "string", minLength: 1 } as const;
function object(properties: Record<string, JsonSchemaType>): JsonSchemaType {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}
const kind = (...kinds: string[]): JsonSchemaType =>
  kinds.length === 1 ? { type: "string", const: kinds[0] } : { type: "string", enum: kinds };
const game = {
  gameId: { type: "string", pattern: "^[a-f0-9-]{36}$" },
  token: text,
} as const;
const action: JsonSchemaType = {
  oneOf: [
    object({ kind: kind("status", "inventory"), characterId: text }),
    object({ kind: kind("examine"), objectId: text }),
    object({ kind: kind("move"), exit: text }),
    object({ kind: kind("take", "pickup", "drop", "deposit", "recall"), objectId: text }),
    object({ kind: kind("put"), objectId: text, containerId: text }),
    object({
      kind: kind("use"),
      toolId: text,
      targetId: text,
      use: { type: "string", enum: ["strike", "pry", "open", "consume"] },
    }),
    object({ kind: kind("light", "put-out", "extinguish"), target: text }),
    object({ kind: kind("listen") }),
    object({ kind: kind("touch") }),
    object({ kind: kind("wait") }),
    object({ kind: kind("talk"), characterId: text }),
    object({ kind: kind("give"), objectId: text, characterId: text }),
  ],
};

const message = (body: unknown) =>
  typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : undefined;

// Look actions are flat records of string operands. Key order is immaterial.
function listedAction(action: Record<string, string>, actions: unknown) {
  const entries = Object.entries(action);
  return (
    Array.isArray(actions) &&
    actions.some((candidate) => {
      const listed = message(candidate);
      return (
        listed &&
        Object.keys(listed).length === entries.length &&
        entries.every(([key, value]) => listed[key] === value)
      );
    })
  );
}

function guestActions(body: Record<string, unknown>) {
  const view = body.answer as Parameters<typeof firstMoves>[0];
  return [...(body.actions as unknown[]), ...firstMoves(view).suggestions];
}

const ids = (list: unknown) =>
  new Set(Array.isArray(list) ? list.map((entry) => message(entry)?.id) : []);

/**
 * The first thing or person `action` names that is not an id `look` listed: a person by the id in
 * its `people`, a thing by the id in its `things`. An exit's id is the name `move` takes, so a move
 * goes to the world, which refuses an exit it does not offer (`too-dark`, `no-exit`) itself.
 */
function unlistedOperand(action: unknown, look: Record<string, unknown> | undefined) {
  const things = ids(look?.things);
  const people = ids(look?.people);
  for (const [field, value] of Object.entries(message(action) ?? {})) {
    if (field === "kind" || field === "use" || field === "exit") continue;
    if (!(field === "characterId" ? people : things).has(value)) return String(value);
  }
  return undefined;
}

/**
 * A world's `/mcp` for a caller with no credential: guest play of the world's private games, with
 * no session and never an authorization challenge. A call to any other tool is handed back as a
 * fresh request for the owner endpoint, which refuses it exactly as before.
 */
export async function handleGuestMcpRequest(
  request: Request,
  guest: GuestMcp,
): Promise<Response | Request> {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== guest.ownOrigin && !guest.clientOrigins?.has(origin))
    return Response.json({ error: "origin_refused" }, { status: 403 });
  // No GET stream, and no 401: a challenge would make the client begin OAuth.
  if (request.method !== "POST") return new Response(null, { status: 405 });
  let body: string;
  try {
    body = (await boundedWorldMcpBody(request)).text;
  } catch {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid_request_body" } },
      { status: 413 },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {}
  const input = message(parsed);
  if (input?.method === "tools/call") {
    const name = message(input.params)?.name;
    if (!(GUEST_MCP_TOOLS as readonly unknown[]).includes(name))
      return new Request(request.url, { method: request.method, headers: request.headers, body });
  }
  const base = `${new URL(request.url).origin}/v1/private-games`;
  const call = (path: string, token: string | undefined, init: RequestInit = {}) => {
    const headers = new Headers({ "content-type": "application/json" });
    if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
    return guest.games(new Request(`${base}${path}`, { ...init, headers }));
  };
  const response = await answerStatelessMcp(
    request,
    body,
    (server, fail) => {
      async function answer(response: Response, pick: (body: Record<string, unknown>) => unknown) {
        const raw = await response.text();
        let body: unknown = raw;
        try {
          body = JSON.parse(raw);
        } catch {}
        const value = message(body);
        if (!response.ok || value === undefined) {
          const error = typeof value?.error === "string" ? value.error : body;
          const text = JSON.stringify({ ok: false, status: response.status, error });
          fail(text);
          return { content: [{ type: "text" as const, text }], isError: true };
        }
        return success(value, await pick(value));
      }
      function success(value: Record<string, unknown>, result: unknown) {
        const content = [{ type: "text" as const, text: JSON.stringify(result) }];
        const played = message(value.answer) ?? value;
        if (played.outcome === "won") content.push({ type: "text", text: "You have won." });
        return { content };
      }
      server.registerTool(
        "start_game",
        {
          description:
            "Start a new private game as a guest. Returns gameId and token (pass both to every later call), the world's opening when it has one, the first answer, howTo and playable suggestions.",
          inputSchema: fromJsonSchema(object({})),
          annotations: { readOnlyHint: false },
        },
        async () =>
          answer(await call("", undefined, { method: "POST", body: "{}" }), (body) => ({
            gameId: message(body.answer)?.gameId,
            token: body.token,
            ...(body.opening !== undefined && { opening: body.opening }),
            answer: body.answer,
            ...firstMoves(body.answer as Parameters<typeof firstMoves>[0]),
          })),
      );
      server.registerTool(
        "view_perceptions",
        {
          _meta: appOnly,
          description:
            "Read perceptions after a journal position, optionally waiting for new ones.",
          annotations: { readOnlyHint: true },
          inputSchema: fromJsonSchema({
            ...object({
              ...game,
              after: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
              // GET /perceptions in docs/protocols/private-games.md.
              waitMs: { type: "integer", minimum: 0, maximum: 30_000 },
            }),
            required: [...Object.keys(game), "after"],
          }),
        },
        async (args) => {
          const {
            gameId,
            token,
            after,
            waitMs = 0,
          } = args as {
            gameId: string;
            token: string;
            after: number;
            waitMs?: number;
          };
          return answer(
            await call(`/${gameId}/perceptions?after=${after}&waitMs=${waitMs}`, token),
            (body) => body,
          );
        },
      );
      for (const name of ["look", "view_state"]) {
        server.registerTool(
          name,
          {
            ...(name === "view_state" && { _meta: appOnly }),
            description:
              "Everything you can act on now: the place, exits, visible things and your inventory (id, name, description), the people here (id, name) and the typed actions accepted now.",
            inputSchema: fromJsonSchema(object(game)),
            annotations: { readOnlyHint: true },
          },
          async (args) => {
            const { gameId, token } = args as { gameId: string; token: string };
            return answer(await call(`/${gameId}/look`, token), (body) => {
              const view = body.answer as Parameters<typeof firstMoves>[0];
              return {
                ...body,
                people: [
                  ...(Array.isArray(body.people) ? body.people : []),
                  { id: view.guestId, name: "you" },
                ],
                actions: guestActions(body),
              };
            });
          },
        );
      }
      for (const name of ["act", "view_act"]) {
        server.registerTool(
          name,
          {
            ...(name === "view_act" && { _meta: appOnly }),
            description:
              "Take one typed action, naming things only by the ids `look` returned. Returns the next answer with the world's text, or its refusal with code and reason.",
            inputSchema: fromJsonSchema(object({ ...game, action })),
            annotations: { readOnlyHint: false },
          },
          async (args) => {
            const { gameId, token, action } = args as {
              gameId: string;
              token: string;
              action: Record<string, string>;
            };
            // Ids only: an operand must be one the current look lists, so no name ever resolves.
            const seen = await call(`/${gameId}/look`, token);
            if (!seen.ok) return answer(seen, (body) => body);
            const look = (await seen.json()) as Record<string, unknown>;
            if (name === "view_act" && !listedAction(action, guestActions(look))) {
              const text = JSON.stringify({ ok: false, status: 422, error: "unlisted-action" });
              fail(text);
              return { content: [{ type: "text" as const, text }], isError: true };
            }
            const read =
              action.kind === "status" || action.kind === "inventory" || action.kind === "examine";
            if (read) {
              const view = look.answer as Parameters<typeof observation>[0];
              const detail = observation(view, action);
              if (detail !== undefined) return success(look, { ...view, observation: detail });
            }
            const unknown = read
              ? String(action.characterId ?? action.objectId)
              : unlistedOperand(action, look);
            if (unknown !== undefined) {
              const text = JSON.stringify({
                ok: false,
                status: 422,
                error: "unknown-id",
                reason: `${unknown} is not an id the current look lists.`,
              });
              fail(text);
              return { content: [{ type: "text" as const, text }], isError: true };
            }
            const response = await call(`/${gameId}/act`, token, {
              method: "POST",
              body: JSON.stringify(action),
            });
            return answer(response, (body) => body);
          },
        );
      }
    },
    {
      name: "clockgrove-world-guest",
      instructions:
        "Play this world as a guest. Call start_game once, then pass its gameId and token on every look and act call. In your first reply, pass on the howTo and suggestions to the player. Act only on ids a look returned; there are no free-text commands.",
    },
  );
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}
