import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import { observation } from "../first-moves.js";
import { findSensitiveText } from "../sensitive-text.js";
import { guestActions, lookThings } from "./private-play.js";
import { defineGuestTool } from "./registry.js";
import { appOnly, game, kind, message, object, text } from "./schema.js";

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
    object({ kind: kind("refill"), target: text, from: text }),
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
    if (
      field === "kind" ||
      field === "use" ||
      field === "exit" ||
      field === "from" ||
      field === "text"
    )
      continue;
    if (!things.has(value)) return value;
  }
  return undefined;
}

/** The private-game door's body for a typed action; an attempt is the referee's. */
function actBody(action: Record<string, string>) {
  return action.kind === "attempt"
    ? { kind: "referee", action: action.text, toolId: action.toolId, targetId: action.targetId }
    : action;
}

defineGuestTool({
  names: ["act", "view_act"],
  register({ server, fail, call, answer, success }) {
    for (const name of ["act", "view_act"]) {
      server.registerTool(
        name,
        {
          ...(name === "view_act" && { _meta: appOnly }),
          description:
            name === "act"
              ? "Take one typed action using ids from look. Talk to a character with an optional topic, say text aloud, give a carried thing to a character, or wait a turn. For an unlisted action use kind attempt with the player's exact words as text and optional toolId and targetId from look. Returns the world's answer, AI ruling or refusal."
              : "Take one action exactly as listed by view_state.",
          inputSchema: fromJsonSchema(
            object({
              ...game,
              action: name === "act" ? { oneOf: [...action.oneOf, attempt] } : action,
            }),
          ),
          annotations: { readOnlyHint: false },
        },
        async (args) => {
          const { gameId, token, action } = args as {
            gameId: string;
            token: string;
            action: Record<string, string>;
          };

          // Text with a sensitive-looking detail goes straight to the door, which screens it before
          // anything is kept; the look first would record a call for an action it then refuses.
          if (Object.values(action).some((value) => findSensitiveText(String(value)).length > 0)) {
            const response = await call(`/${gameId}/act`, token, {
              method: "POST",
              body: JSON.stringify(actBody(action)),
            });
            return answer(response, (body) => body);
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
              reason:
                "That is not something the current look lists. Look again and use one of its ids.",
            });
            fail(text);
            return { content: [{ type: "text" as const, text }], isError: true };
          }
          const response = await call(`/${gameId}/act`, token, {
            method: "POST",
            body: JSON.stringify(actBody(action)),
          });
          return answer(response, (body) => body);
        },
      );
    }
  },
});
