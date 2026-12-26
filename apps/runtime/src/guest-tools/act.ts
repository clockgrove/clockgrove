import { sha256Hex } from "@clockgrove/kernel";
import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import { observation } from "../first-moves.js";
import { NO_FILE } from "../media-desk.js";
import { PERSONAL_DETAILS_HEADER } from "../personal-details.js";
import { findSensitiveText } from "../sensitive-text.js";
import { type ShownFile, withFile } from "./opened-file.js";
import { guestActions, lookThings } from "./private-play.js";
import { defineGuestTool, type GuestToolContext } from "./registry.js";
import {
  appOnly,
  type Fields,
  game,
  KEY_REUSED,
  KEYED,
  key,
  kind,
  message,
  OPENS,
  object,
  presents,
  text,
  ticket,
} from "./schema.js";
import { SharedRefusal } from "./shared-play.js";
import { turnContent } from "./turn-content.js";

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
    object({ kind: kind("shove", "hush"), characterId: text }),
    // Match the private-games.ts say action limit.
    object({ kind: kind("say"), text: { ...text, maxLength: 1000 } }),
    object({ kind: kind("whisper"), personId: text, text: { ...text, maxLength: 1000 } }),
    object({ kind: kind("give"), objectId: text, characterId: text }),
    object({ kind: kind("lift", "hold"), objectId: text, personId: text }),
    // Held to another thing rather than by a person: a lit light to wax, say.
    object({ kind: kind("hold"), objectId: text, targetId: text }),
    {
      ...object({ kind: kind("pour"), objectId: text, into: text }),
      required: ["kind", "objectId"],
    },
    object({ kind: kind("leg-up", "steady"), exit: text, personId: text }),
    {
      ...object({
        kind: kind("accept"),
        personId: text,
        help: { type: "string", enum: ["lift", "hold", "leg-up", "steady", "give"] },
        objectId: text,
        exit: text,
      }),
      required: ["kind", "personId", "help"],
    },
    object({ kind: kind("decline"), personId: text }),
    object({ kind: kind("let-go") }),
    // An exit here by its name, or a thing by its id; a word is one short spoken line.
    {
      ...object({
        kind: kind("unfasten", "fasten"),
        target: text,
        word: { ...text, maxLength: 64 },
      }),
      required: ["kind", "target"],
    },
    {
      ...object({ kind: kind("force"), target: text, toolId: text }),
      required: ["kind", "target"],
    },
    object({ kind: kind("brace"), objectId: text, exit: text }),
    // Know-how by its id, to or from a person here by their id in look's people.
    object({ kind: kind("teach"), knowHow: text, to: text }),
    object({ kind: kind("learn"), knowHow: text, from: text }),
    object({ kind: kind("read"), objectId: text }),
    object({ kind: kind("rest") }),
    // A piece by its id in the answer's holding.
    object({ kind: kind("show", "pass"), pieceId: text, personId: text }),
    object({ kind: kind("play"), pieceId: text }),
    // A photo or recording of the player's own that passed the desk, then the thing it became.
    object({ kind: kind("bring"), item: text }),
    object({ kind: kind("play"), objectId: text }),
  ],
};

const asIs = (body: Fields) => body;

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

// Talk, shove, hush, give, whisper, teach and learn go to the engine for unknown-character, not-present and
// not-held, as does a played piece; know-how and pieces are no things look lists.
function unlistedOperand(
  action: Record<string, string>,
  look: Record<string, unknown> | undefined,
) {
  // A recall names a thing another visitor holds, which look never lists: the simulator decides.
  if (
    [
      "talk",
      "shove",
      "hush",
      "give",
      "say",
      "whisper",
      "recall",
      "teach",
      "learn",
      "play",
      // A bring names the player's own item, which the world's record knows and look does not.
      "bring",
    ].includes(action.kind ?? "")
  )
    return;
  // A yes names the ask's thing, which may be in the asker's hands: the simulator matches it.
  if (action.kind === "accept") return;
  // A person's id is in people, not things; the engine refuses an unknown one.
  if (action.personId !== undefined && action.objectId === undefined) return;
  const things = ids(look?.things);
  for (const [field, value] of Object.entries(action)) {
    if (
      field === "kind" ||
      field === "use" ||
      field === "exit" ||
      field === "from" ||
      field === "text" ||
      field === "personId" ||
      field === "word" ||
      // A fastening's target may be an exit's name; the engine decides it.
      (field === "target" && ["unfasten", "fasten", "force"].includes(action.kind ?? ""))
    )
      continue;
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

/** `body` without the words of `mediaId` wherever it names it: the item was deleted. */
function withoutWords(body: Fields, mediaId: unknown): Fields {
  return JSON.parse(JSON.stringify(body), (_key, value: unknown) => {
    const named = Array.isArray(value) ? undefined : message(value);
    if (named === undefined || named.mediaId !== mediaId) return value;
    const { words: _words, ...rest } = named;
    return rest;
  });
}

/**
 * Asks what the player's app may open of the photo or recording an act just showed or played; the
 * file it can show goes to `shown`.
 */
function opener(
  call: GuestToolContext["call"],
  gameId: string,
  token: string,
  presents: string | undefined,
  shown: ShownFile[],
) {
  return async (body: Fields): Promise<Fields> => {
    const media = message(body.media);
    if (media === undefined) return body;
    // A brought one is named by its item, so a repeat finds its own play after later acts too.
    const thing = media.mediaId ?? media.objectId;
    const play = {
      method: "POST",
      body: JSON.stringify({ version: 1, thing, presents, pass: media.pass }),
    };
    const response = await call(`/${gameId}/media/open`, token, play).catch(() => undefined);
    const opened = message(await response?.json().catch(() => undefined));
    // The act stands and its words are here, whatever became of the file.
    const { kind: _kind, error: _error, ...may } = opened ?? { reason: NO_FILE };
    const {
      media: file,
      shown: one,
      gone = response?.status === 404,
    } = await withFile(may, () => call(`/${gameId}/media/file`, token, play));
    if (one) shown.push(one);
    // Only that answer says whether this app may have the world's own asset.
    const { assetId: _assetId, pass: _pass, ...played } = media;
    const answered = { ...body, media: { ...played, ...file } };
    return gone && media.mediaId !== undefined ? withoutWords(answered, media.mediaId) : answered;
  };
}

/** The private-game door's body for a typed action; an attempt is the referee's. */
function actBody(action: Record<string, string>) {
  return action.kind === "attempt"
    ? { kind: "referee", action: action.text, toolId: action.toolId, targetId: action.targetId }
    : action;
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
              ? `Take one typed action using ids from look. Talk to a character with an optional topic, shove a character, hush a character (ask it not to tell others what it knows of you), say text aloud, whisper text to a person by their id in look's people, give a carried thing to a character or offer it to another visitor (by its id in people; they take it only with accept and help give), teach know-how you hold (by its id in knowHow) to a person here or learn it from a character here, read a thing that holds know-how, rest a turn where tiredness counts, show or pass a hidden piece you hold (pieceId from your answer's holding) to a visitor here by personId or play it for everyone here, bring into the game with kind bring a photo or recording of the player's own by the item game_media_bring gave, show or play a photo, recording or film with kind play and its objectId for everyone here, call back with kind recall at the world's entry a thing another visitor holds (by its name), wait a turn, pour a carried holder (into another holder or onto a thing, or onto the ground without into), or hold a carried thing such as a lit light to another thing with objectId and targetId. Together with a person in people: lift (a thing too heavy for one) or hold (a carried thing) with objectId and personId, leg-up or steady with exit and personId; that person answers decline with your personId, or accept with your personId and the help and objectId or exit their together lists, and let-go ends it. For an unlisted action use kind attempt with the player's exact words as text and optional toolId and targetId from look. Returns the world's answer, AI ruling or refusal. After a personal-details refusal, tell the player what it says and send nothing more: only when the player then chooses to share the detail, or says the refusal was wrong, send the same action again with its confirmation or correction as ticket.${OPENS}${KEYED}`
              : "Take one action exactly as listed by view_state.",
          inputSchema: fromJsonSchema(
            name === "act"
              ? ({
                  ...(object({
                    ...game,
                    action: { oneOf: [...action.oneOf, attempt] },
                    key,
                    ticket,
                    presents,
                  }) as object),
                  required: ["gameId", "token", "action"],
                } as JsonSchemaType)
              : object({ ...game, action }),
          ),
          annotations: { readOnlyHint: false },
        },
        async (args) => {
          const { gameId, token, presents } = args as {
            gameId: string;
            token: string;
            presents?: string;
          };
          const result = await runAction(args);
          if (name !== "act" || !("structuredContent" in result) || !result.structuredContent)
            return result;
          const extra = await turnContent(
            shared,
            gameId,
            token,
            presents,
            result.structuredContent,
          );
          return { ...result, content: [...result.content, ...extra] };
        },
      );

      async function runAction(args: unknown) {
        const { gameId, token, action, key, ticket, presents } = args as {
          gameId: string;
          token: string;
          action: Record<string, string>;
          key?: string;
          ticket?: string;
          presents?: string;
        };

        const shown: ShownFile[] = [];
        const pick = name === "act" ? opener(call, gameId, token, presents, shown) : asIs;
        const played = async (response: Response) => {
          const result = await answer(response, pick);
          return { ...result, content: [...result.content, ...shown] };
        };
        const post = {
          method: "POST",
          ...(ticket !== undefined && { headers: { [PERSONAL_DETAILS_HEADER]: ticket } }),
        };
        // Sorted keys: the same action sends the same body, which is the key's request.
        const body = JSON.stringify(
          action.kind === "attempt"
            ? actBody(action)
            : Object.fromEntries(Object.entries(action).sort(([a], [b]) => (a < b ? -1 : 1))),
        );
        const id = key === undefined ? undefined : actionId(key);
        type Result = {
          content: { type: "text"; text: string }[];
          structuredContent?: Fields;
          isError?: boolean;
        };
        // A repeat answers as the first call was answered; the world never acts on it again.
        // With `kept`, an answer given before the game acted is stored under the key first.
        const repeated = async (id: string, kept?: Result) => {
          let taken: Fields;
          try {
            taken = await shared.required(
              "games",
              `/internal/private-game-actions/${gameId}/${id}`,
              token,
              { request: body, ...(kept && { answer: JSON.stringify(kept) }) },
            );
          } catch (error) {
            if (!(error instanceof SharedRefusal)) throw error;
            const status = Number(error.body.status);
            return answer(new Response(JSON.stringify(error.body), { status }), asIs);
          }
          if (taken.taken !== true) {
            if (kept?.isError) fail(kept.content[0]?.text ?? "");
            return kept;
          }
          if (taken.same !== true) {
            const text = JSON.stringify(KEY_REUSED);
            fail(text);
            return { content: [{ type: "text" as const, text }], isError: true };
          }
          if (Number(taken.status) === 0) {
            const first = taken.body as Result;
            if (first.isError) fail(first.content[0]?.text ?? "");
            return first;
          }
          const first = new Response(JSON.stringify(taken.body), {
            status: Number(taken.status),
          });
          return played(first);
        };
        const kept = async (result: Result) =>
          id === undefined ? result : ((await repeated(id, result)) ?? result);
        if (id !== undefined) {
          const first = await repeated(id);
          if (first !== undefined) return first;
        }

        // Text with a sensitive-looking detail goes straight to the door, which screens it before
        // anything is kept; the look first would record a call for an action it then refuses.
        // A key goes with it, so an action the door lets through is answered once.
        if (Object.values(action).some((value) => findSensitiveText(String(value)).length > 0)) {
          const query = id === undefined ? "" : `?actionId=${id}`;
          const response = await call(`/${gameId}/act${query}`, token, { ...post, body });
          return answer(response, asIs);
        }
        const seen = await call(`/${gameId}/look`, token);
        if (!seen.ok) return answer(seen, asIs);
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
          if (detail !== undefined) return kept(success(look, { ...view, observation: detail }));
        }
        const unknown = read
          ? String(action.characterId ?? action.objectId)
          : unlistedOperand(action, look);
        const keyed = id === undefined ? "" : `actionId=${id}&`;
        // An operand the look no longer lists reaches the world only when another visitor took
        // it since the caller's last turn, so the refusal names that change; else it is unknown.
        const contested =
          unknown !== undefined && !read
            ? await call(`/${gameId}/act?${keyed}contested=1`, token, { ...post, body })
            : undefined;
        const unknownId =
          unknown !== undefined &&
          (!contested ||
            (contested.status === 422 &&
              message(
                await contested
                  .clone()
                  .json()
                  .catch(() => undefined),
              )?.error === "unknown-id"));
        if (unknownId) {
          const text = JSON.stringify({
            ok: false,
            status: 422,
            error: "unknown-id",
            reason:
              "That is not something the current look lists. Look again and use one of its ids.",
          });
          if (id === undefined) fail(text);
          return kept({ content: [{ type: "text" as const, text }], isError: true });
        }
        const response =
          contested ??
          (await call(`/${gameId}/act${keyed && `?${keyed.slice(0, -1)}`}`, token, {
            ...post,
            body,
          }));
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
        return played(response);
      }
    }
  },
});
