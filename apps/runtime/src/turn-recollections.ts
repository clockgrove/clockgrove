import {
  CLIENT_PRESENTS,
  ContractDecodeError,
  decodeConversationReadRequest,
  exactKeys,
  hearingWindow,
  literal,
  nonNegativeInteger,
  string,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { guestTurnContext, spokenSession } from "./guest-talk.js";
import { notebookPlace } from "./notebook.js";
import type { RouteServer } from "./routes/group.js";
import type { RuntimeScope } from "./types.js";
import { refuseOnlooker } from "./world-commands.js";
import { worldTurn } from "./world-media.js";

/** A selector can name an existing record, never supply its contents. */
export async function recollection(
  server: RouteServer,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  conversationReader: () => Promise<TrustedExecutionContext>,
  asked: "board" | "memory" | "review",
  body: Record<string, unknown>,
) {
  refuseOnlooker(context);
  const base = ["scope", "turnMedia"];
  const presents = literal(body.presents ?? "text", CLIENT_PRESENTS, "presents");
  const reads = server.bindings.worldCommands;
  const factory = server.bindings.worldMedia;
  const turn = {
    scope,
    holder: JSON.stringify([context.principalId, context.personaId]),
    grant: () => server.mediaGrant(scope, context),
    presents,
    automatic: false,
    story: async () => undefined,
  };
  const reply = (content: readonly object[]) => ({ ok: true, answer: { version: 1, content } });
  const text = (text: string) => ({ type: "text", text });
  const off = { ...text("Media is off."), _meta: { reason: "off" } };
  const account = async (gameId: unknown) => {
    const id = string(gameId, "gameId");
    const games = await reads?.visitorGames?.(scope, context);
    const game = games?.ended.find((game) => game.id === id);
    return game && "knowledge" in game ? game.knowledge : undefined;
  };
  if (asked === "board") {
    exactKeys(body, base, ["presents", "gameId", "before"], "turn");
    const before =
      body.before === undefined ? undefined : notebookPlace(string(body.before, "before"));
    if (body.before !== undefined && !before)
      throw new ContractDecodeError("before", "expected a notebook cursor");
    if (!factory) return reply([off]);
    const notebook = await reads?.notebook?.(scope, context, before ? { before } : {});
    if (!notebook || !("entries" in notebook)) return reply([text("Notebook unavailable.")]);
    const revealed = body.gameId === undefined ? undefined : (await account(body.gameId))?.words;
    if (body.gameId !== undefined && revealed === undefined) return reply([]);
    const board = { notebook, revealed };
    return reply((await worldTurn(factory, { ...turn, answer: board, board }, "pictures")).content);
  }
  let hearing: ReturnType<typeof hearingWindow> = null;
  if (asked === "review") {
    exactKeys(body, [...base, "gameId", "actor", "from", "until"], ["presents"], "turn");
    const from = nonNegativeInteger(body.from, "from");
    const until = nonNegativeInteger(body.until, "until");
    if (until <= from) throw new ContractDecodeError("until", "expected a nonempty window");
    const actor = string(body.actor, "actor");
    const character = (await account(body.gameId))?.characters.find((one) => one.actor === actor);
    if (character) hearing = hearingWindow(character, from, until);
  } else {
    exactKeys(body, [...base, "sessionId", "sequence", "source"], ["presents"], "turn");
    const sequence = nonNegativeInteger(body.sequence, "sequence");
    const source = nonNegativeInteger(body.source, "source");
    const { sessionId, afterSequence } = decodeConversationReadRequest({
      version: 1,
      ...scope,
      sessionId: body.sessionId,
      afterSequence: sequence - 1,
      limit: 1,
    });
    const observer = await conversationReader();
    const { personaId } = observer;
    if (!personaId || personaId !== context.personaId) return reply([]);
    // Whoever may not read conversations still heard what was said aloud to them.
    const aloud = !observer.privacyCeiling.allowedCategories.includes("conversation");
    const participant = { ...(aloud ? guestTurnContext(observer) : observer), personaId };
    const page = await server.bindings.conversations?.((store) =>
      store.read(participant, scope, sessionId, afterSequence, 1),
    );
    if (aloud && page && !spokenSession(page.session)) return reply([]);
    const message = page?.messages[0];
    const cue =
      message?.role === "actor" &&
      message.sequence === sequence &&
      message.grounding?.sources?.[source]?.memory;
    if (cue) {
      const { witness, ...sound } = cue;
      hearing = hearingWindow({ actor: witness, sounds: [{ ...sound, at: 0 }] }, 0, sound.lengthMs);
    }
  }
  if (!hearing?.sounds.length) return reply([]);
  const { transcript, ...memory } = hearing;
  const words = text("Clip transcript: " + transcript.map((line) => line.name).join(" "));
  if (!factory) return reply([words, off]);
  const { content } = await worldTurn(factory, { ...turn, answer: memory, memory }, "radio");
  return reply(content.some((block) => block.type === "audio") ? content : [words, ...content]);
}
