import { sha256Hex } from "@clockgrove/kernel";
import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import { observation } from "../first-moves.js";
import { guestActions, lookThings } from "./private-play.js";
import { defineGuestTool } from "./registry.js";
import {
  appOnly,
  type Fields,
  game,
  KEY_REUSED,
  KEYED,
  key,
  kind,
  message,
  object,
  text,
} from "./schema.js";
import { SharedRefusal } from "./shared-play.js";

const action = {
  oneOf: [
    object({ kind: kind("status", "inventory"), characterId: text }),
    object({ kind: kind("examine"), objectId: text }),
    object({ kind: kind("move"), exit: text }),
    object({ kind: kind("pickup", "drop", "deposit", "recall"), objectId: text }),
    object({ kind: kind("put"), objectId: text, containerId: text }),
    object({
      kind: kind("use"),
      toolId: text,
      targetId: text,
      use: { type: "string", enum: ["strike", "pry", "open", "consume"] },
    }),
    object({ kind: kind("light", "extinguish"), target: text }),
    object({ kind: kind("listen") }),
    object({ kind: kind("touch") }),
    object({ kind: kind("wait") }),
    {
      ...object({ kind: kind("talk"), characterId: text, topic: text }),
      required: ["kind", "characterId"],
    },
    // Match the private-games.ts say action limit.
    object({ kind: kind("say"), text: { ...text, maxLength: 1000 } }),
    object({ kind: kind("give"), objectId: text, characterId: text }),
  ],
};

const attempt = {
  ...(object({ kind: kind("attempt"), text, toolId: text, targetId: text }) as object),
  required: ["kind", "text"],
} as JsonSchemaType;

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

const ids = (list: unknown) =>
  new Set(Array.isArray(list) ? list.map((entry) => message(entry)?.id) : []);

// Talk and give go to the engine for unknown-character, not-present and not-held.
function unlistedOperand(
  action: Record<string, string>,
  look: Record<string, unknown> | undefined,
) {
  if (action.kind === "talk" || action.kind === "give" || action.kind === "say") return;
  const things = ids(look?.things);
  for (const [field, value] of Object.entries(action)) {
    if (field === "kind" || field === "use" || field === "exit" || field === "text") continue;
    if (!things.has(value)) return value;
  }
  return undefined;
}

/** The act route's actionId for a key: its sha256 shaped as the UUID v4 that route accepts. */
function actionId(key: string) {
  const hex = sha256Hex(new TextEncoder().encode(key));
  const variant = ((Number.parseInt(hex[16]!, 16) & 3) | 8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

defineGuestTool({
  names: ["act", "view_act"],
  register({ server, fail, call, answer, success, shared }) {
    for (const name of ["act", "view_act"]) {
      server.registerTool(
        name,
        {
          ...(name === "view_act" && { _meta: appOnly }),
          description:
            name === "act"
              ? `Take one typed action using ids from look. Talk to a character with an optional topic, say text aloud, give a carried thing to a character, or wait a turn. For an unlisted action use kind attempt with the player's exact words as text and optional toolId and targetId from look. Returns the world's answer, AI ruling or refusal.${KEYED}`
              : "Take one action exactly as listed by view_state.",
          inputSchema: fromJsonSchema(
            name === "act"
              ? ({
                  ...(object({
                    ...game,
                    action: { oneOf: [...action.oneOf, attempt] },
                    key,
                  }) as object),
                  required: ["gameId", "token", "action"],
                } as JsonSchemaType)
              : object({ ...game, action }),
          ),
          annotations: { readOnlyHint: false },
        },
        async (args) => {
          const { gameId, token, action, key } = args as {
            gameId: string;
            token: string;
            action: Record<string, string>;
            key?: string;
          };
          const body = JSON.stringify(
            action.kind === "attempt"
              ? {
                  kind: "referee",
                  action: action.text,
                  toolId: action.toolId,
                  targetId: action.targetId,
                }
              : action,
          );
          const id = key === undefined ? undefined : actionId(key);
          // A repeat answers as the first call was answered; the world never acts on it again.
          const repeated = async (id: string) => {
            let taken: Fields;
            try {
              taken = await shared.required(
                "games",
                `/internal/private-game-actions/${gameId}/${id}`,
                token,
                body,
              );
            } catch (error) {
              if (!(error instanceof SharedRefusal)) throw error;
              const status = Number(error.body.status);
              return answer(new Response(JSON.stringify(error.body), { status }), (body) => body);
            }
            if (taken.taken !== true) return undefined;
            if (taken.same !== true) {
              const text = JSON.stringify(KEY_REUSED);
              fail(text);
              return { content: [{ type: "text" as const, text }], isError: true };
            }
            const first = new Response(JSON.stringify(taken.body), {
              status: Number(taken.status),
            });
            return answer(first, (body) => body);
          };
          if (id !== undefined) {
            const first = await repeated(id);
            if (first !== undefined) return first;
          }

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
            const detail = observation(view, action, lookThings(look));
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
          const response = await call(
            id === undefined ? `/${gameId}/act` : `/${gameId}/act?actionId=${id}`,
            token,
            { method: "POST", body },
          );
          if (id !== undefined && response.status === 409) {
            const refusal = message(
              await response
                .clone()
                .json()
                .catch(() => undefined),
            );
            if (refusal?.error === "duplicate-action") {
              const first = await repeated(id);
              if (first !== undefined) return first;
            }
          }
          return answer(response, (body) => body);
        },
      );
    }
  },
});
