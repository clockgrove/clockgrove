import {
  type ConversationParticipant,
  ConversationRefusedError,
  type ConversationResponse,
  type ConversationStore,
  type LoadedTalk,
  type OpenConversation,
  type OwnerTalkRequest,
  type PromptDisclosure,
  promptMemories,
} from "@clockgrove/application";
import {
  type BrowserScope,
  type ChannelIngressMetadata,
  type ConversationSession,
  decodeConversationArchiveRequest,
  decodeConversationDeleteRequest,
  decodeConversationListRequest,
  decodeConversationReadRequest,
  decodeConversationTitleRequest,
  decodeCreateConversationRequest,
  decodeOfferChooseRequest,
  decodeOfferShowRequest,
  decodeTalkRequest,
  decodeTalkStreamFrame,
  decodeTurnRequest,
  isScriptedQuestion,
  memoryClaim,
  type ObjectId,
  type ReplySource,
  scriptedConversationText,
  scriptedMemoryAnswer,
  type TalkStreamFrame,
  type TurnRequest,
  type TurnStatus,
  type VoiceMode,
  wireValue,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { memoryWords, sourceOf } from "./reply-claims.js";

/** The conversation routes of the HTTP API (`docs/protocols/conversations.openapi.json`). */
export const CONVERSATION_ROUTES = [
  "/v1/runtime/conversations/create",
  "/v1/runtime/conversations/list",
  "/v1/runtime/conversations/read",
  "/v1/runtime/conversations/title",
  "/v1/runtime/conversations/archive",
  "/v1/runtime/conversations/delete",
  "/v1/runtime/talk",
  "/v1/runtime/turns/status",
  "/v1/runtime/turns/cancel",
  "/v1/runtime/conversations/offers",
  "/v1/runtime/conversations/offers/choose",
] as const;
export type ConversationRoute = (typeof CONVERSATION_ROUTES)[number];

/** Private session operations on an active branch; commerce has its own authority. */
export const BRANCH_SESSION_ROUTES: ReadonlySet<ConversationRoute> = new Set([
  "/v1/runtime/conversations/create",
  "/v1/runtime/conversations/list",
  "/v1/runtime/conversations/read",
  "/v1/runtime/conversations/title",
  "/v1/runtime/conversations/archive",
  "/v1/runtime/conversations/delete",
  "/v1/runtime/talk",
  "/v1/runtime/turns/status",
  "/v1/runtime/turns/cancel",
]);
/**
 * The conversation routes a free-text safety rule gates: Talk sends text and create opens a chat.
 * Reading, titling, archiving or deleting one's own sessions, turn status and cancel, and offers send
 * no free text to anyone, so a player without the claim keeps them.
 */
export const FREE_TEXT_CONVERSATION_ROUTES: ReadonlySet<ConversationRoute> = new Set([
  "/v1/runtime/conversations/create",
  "/v1/runtime/talk",
]);

/** The conversation routes that only read, which someone who only looks on in a private world keeps. */
export const READ_CONVERSATION_ROUTES: ReadonlySet<ConversationRoute> = new Set([
  "/v1/runtime/conversations/list",
  "/v1/runtime/conversations/read",
  "/v1/runtime/turns/status",
  "/v1/runtime/conversations/offers",
]);

/** Runs one operation against a store over its own connection. */
export type ConversationStores = <T>(
  operation: (store: ConversationStore) => Promise<T>,
) => Promise<T>;

/**
 * The scripted model fixture's answer (scripted models stay deterministic fixtures). It
 * depends only on its own session, so two sessions' answers show their histories are separate.
 *
 * The fixture is scripted by its input: a first line `fixture:propose <path>` makes it propose the
 * rest of the text as that document's content, the way a model returns a path it chose;
 * `fixture:propose <path> +<n>` appends `n` dots (at most 99,999), so a proposal can outgrow the
 * 1 KiB message that carries it (issue 500). The
 * proposal is validated as any model proposal is (`docs/protocols/context-assembly.md`).
 *
 * `fixture:offer <objectId> <kind>` proposes a `resource.offer` world command; `fixture:stale-offer
 * <objectId> <kind>` proposes the same command marked `stale`, so the responder expects the world as
 * it was before its last change and the world owner refuses it (`revision_conflict`).
 * `fixture:call <capability> <type>` proposes an arbitrary capability, which the registry's grants
 * then decide (the injection journey); `fixture:use <capability> <json>` proposes any capability
 * with that input, once: when the turn's prompt already holds a tool's recorded result
 * (`evidenced`), it answers instead, so a turn makes one call and comes to rest (issue 674).
 */
export function scriptedConversationReply(
  session: ConversationSession,
  caretakerMessages: number,
  input: string,
  evidenced = false,
  disclosure?: PromptDisclosure,
  communicationStyle?: string,
): ConversationResponse & { readonly stale?: true } {
  if (disclosure !== undefined && isScriptedQuestion(input)) {
    const personaId = String(session.participants[0]?.personaId ?? "");
    const sources = disclosure.memories.flatMap((memory): ReplySource[] => {
      const claim = memoryClaim(memory.text, session.actorId, personaId);
      return claim ? [sourceOf({ ...memory, words: memoryWords(memory, personaId) }, claim)] : [];
    });
    const first = (count: number) => ({
      text: scriptedMemoryAnswer(sources.slice(0, count), disclosure.withheld),
      ...(count > 0 && { sources: sources.slice(0, count) }),
    });
    return { ...first(sources.length), cut: { sentences: sources.length, first } };
  }
  const text = scriptedConversationText(caretakerMessages, communicationStyle);
  const offer = /^fixture:(offer|stale-offer) (\S+) (\S+)$/.exec(input);
  if (offer !== null)
    return {
      text,
      command: {
        capability: "world.command",
        input: { type: "resource.offer", objectId: offer[2], kind: offer[3] },
      },
      ...(offer[1] === "stale-offer" ? { stale: true as const } : {}),
    };
  const call = /^fixture:call (\S+) (\S+)$/.exec(input);
  if (call !== null)
    return {
      text,
      command: {
        capability: call[1] as string,
        input: { type: call[2], objectId: "any", kind: "any" },
      },
    };
  // `fixture:use <capability> <json>` proposes any capability with that input (issue 322).
  const use = /^fixture:use (\S+) (\{[\s\S]*\})$/.exec(input);
  if (use !== null) {
    if (evidenced) return { text };
    let parsed: unknown;
    try {
      parsed = JSON.parse(use[2] as string);
    } catch {
      return { text };
    }
    return { text, command: { capability: use[1] as string, input: parsed } };
  }
  const script = /^fixture:propose (\S+)(?: \+([1-9][0-9]{0,4}))?\n([\s\S]*)$/.exec(input);
  const [, path, pad, content] = script ?? [];
  if (path === undefined || content === undefined) return { text };
  return {
    text,
    proposal: { path, content: pad === undefined ? content : content + ".".repeat(Number(pad)) },
  };
}

/** A turn owner's answer across RPC, where error classes do not survive: a value or a refusal. */
export type TurnOwnerAnswer<T> =
  | { readonly value: T; readonly refused?: undefined }
  | { readonly refused: ConversationRefusedError["code"]; readonly value?: undefined };

/**
 * The actor owners that run turns (`ActorAgentDO`), addressed by the session's actor. Talk answers
 * an NDJSON stream of `TalkStreamFrame`s that ends with the receipt or the refusal.
 */
export interface TurnOwners {
  loadTalk?(participant: ConversationParticipant, input: OpenConversation): Promise<LoadedTalk>;
  talk(
    actorId: string,
    participant: ConversationParticipant,
    context: TrustedExecutionContext,
    request: OwnerTalkRequest,
  ): Promise<ReadableStream<Uint8Array>>;
  status(
    actorId: string,
    participant: ConversationParticipant,
    context: TrustedExecutionContext,
    request: TurnRequest,
  ): Promise<TurnOwnerAnswer<TurnStatus>>;
  cancel(
    actorId: string,
    participant: ConversationParticipant,
    context: TrustedExecutionContext,
    request: TurnRequest,
  ): Promise<TurnOwnerAnswer<TurnStatus>>;
}

export interface ConversationCall {
  readonly ingress?: ChannelIngressMetadata;
  /** The scope to authorize: the request's world timeline and space. */
  readonly scope: BrowserScope;
  /** The actor a new session addresses; the caller checks it is projected first. */
  readonly actorId?: ObjectId;
  /** `voice` is the addressed entity's declared Conversation mode, when the call names one. */
  readonly run?: (
    store: ConversationStore,
    participant: ConversationParticipant,
    voice?: VoiceMode,
  ) => Promise<unknown>;
  /** A call its session's actor owner answers: Talk, a turn's status, a cancel. */
  readonly owner?: {
    readonly sessionId: string;
    readonly run: (
      owners: TurnOwners,
      actorId: string,
      participant: ConversationParticipant,
      context: TrustedExecutionContext,
    ) => Promise<ReadableStream<Uint8Array> | TurnOwnerAnswer<TurnStatus>>;
  };
}

/** Decodes a conversation route's body into its scope and its store operation. */
export function conversationCall(route: ConversationRoute, body: unknown): ConversationCall {
  switch (route) {
    case "/v1/runtime/conversations/create": {
      const input = decodeCreateConversationRequest(body);
      return {
        scope: input.scope,
        actorId: input.actorId,
        // The session opens in the voice the addressed entity declares (its Conversation mode).
        run: (store, participant, voice) => {
          if (voice === undefined) throw new Error("a new session needs the entity's voice");
          return store.open(participant, { ...input, voiceMode: voice });
        },
      };
    }
    case "/v1/runtime/conversations/list": {
      const input = decodeConversationListRequest(body);
      return {
        scope: input.scope,
        run: async (store, participant) => ({
          sessions: await store.list(participant, input.scope, input.actorId),
        }),
      };
    }
    case "/v1/runtime/conversations/read": {
      const input = decodeConversationReadRequest(body);
      return {
        scope: input.scope,
        run: (store, participant) =>
          store.read(participant, input.scope, input.sessionId, input.afterSequence, input.limit),
      };
    }
    case "/v1/runtime/conversations/title": {
      const input = decodeConversationTitleRequest(body);
      return {
        scope: input.scope,
        run: (store, participant) =>
          store.title(participant, input.scope, input.sessionId, input.title),
      };
    }
    // Offers (issue 329): the session's actor's offers, shown and chosen by its participant. No
    // world mode refuses them; they spend nothing.
    case "/v1/runtime/conversations/offers": {
      const input = decodeOfferShowRequest(body);
      return {
        scope: input.scope,
        run: (store, participant) => store.showOffers(participant, input),
      };
    }
    case "/v1/runtime/conversations/offers/choose": {
      const input = decodeOfferChooseRequest(body);
      return {
        scope: input.scope,
        run: (store, participant) => store.chooseOffer(participant, input),
      };
    }
    case "/v1/runtime/conversations/archive": {
      const input = decodeConversationArchiveRequest(body);
      return {
        scope: input.scope,
        run: (store, participant) =>
          store.archive(participant, input.scope, input.sessionId, input.archived),
      };
    }
    case "/v1/runtime/conversations/delete": {
      const input = decodeConversationDeleteRequest(body);
      return {
        scope: input.scope,
        run: async (store, participant) => {
          await store.delete(participant, input.scope, input.sessionId);
          return { deleted: true };
        },
      };
    }
    case "/v1/runtime/talk": {
      const input = decodeTalkRequest(body);
      return {
        scope: input.scope,
        ...(input.ingress === undefined ? {} : { ingress: input.ingress }),
        owner: {
          sessionId: input.sessionId,
          run: (owners, actorId, participant, context) =>
            owners.talk(actorId, participant, context, input),
        },
      };
    }
    case "/v1/runtime/turns/status":
    case "/v1/runtime/turns/cancel": {
      const input = decodeTurnRequest(body);
      const cancel = route === "/v1/runtime/turns/cancel";
      return {
        scope: input.scope,
        owner: {
          sessionId: input.sessionId,
          run: (owners, actorId, participant, context) =>
            cancel
              ? owners.cancel(actorId, participant, context, input)
              : owners.status(actorId, participant, context, input),
        },
      };
    }
  }
}

/** The HTTP status of each refusal. */
export const CONVERSATION_REFUSAL_STATUS: Readonly<
  Record<ConversationRefusedError["code"], number>
> = {
  canonical_talk_use_why: 409,
  channel_identity_unverified: 403,
  channel_thread_reused: 409,
  reply_not_found: 409,
  conversation_not_found: 404,
  conversation_not_active: 409,
  conversation_full: 409,
  conversation_limit_reached: 409,
  message_id_reused: 409,
  conversation_busy: 409,
  turn_not_found: 404,
  turn_cancelled: 409,
  conversation_muted: 409,
  world_mode_refused: 409,
  branch_stopped: 409,
  principal_suspended: 403,
  principal_rate_limited: 429,
  principal_warned: 409,
  offer_not_available: 409,
};

/** NDJSON framing of a streamed Talk: one frame per line. */
export function encodeTalkFrame(frame: TalkStreamFrame): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(wireValue(frame))}\n`);
}

/** Reads a streamed Talk to its last frame, the durable outcome; undefined if the stream broke. */
export async function lastTalkFrame(
  stream: ReadableStream<Uint8Array>,
): Promise<TalkStreamFrame | undefined> {
  const decoder = new TextDecoder();
  let buffered = "";
  let last: TalkStreamFrame | undefined;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) if (line !== "") last = decodeTalkStreamFrame(JSON.parse(line));
    }
  } catch {
    return undefined;
  }
  return last?.type === "delta" ? undefined : last;
}

export { ConversationRefusedError };

/** Speak only from personal transfers admitted for this question. */
export function transferAnswer(
  prompt: string,
  input: string,
  personaId: string,
): ConversationResponse | undefined {
  if (!isScriptedQuestion(input)) return;
  const sources = promptMemories(prompt).flatMap((memory) => {
    const { transfer } = memory;
    if (!transfer) return [];
    const { thing, place } = transfer;
    const claim = memoryClaim(`I ${transfer.action} the ${thing} in the ${place}.`, "", personaId);
    if (!claim) return [];
    return [sourceOf({ ...memory, words: memoryWords(memory, personaId) }, claim)];
  });
  if (!sources.length) return;
  const first = (count: number) => {
    const kept = sources.slice(0, count);
    return { text: scriptedMemoryAnswer(kept, 0), ...(kept.length > 0 && { sources: kept }) };
  };
  return { ...first(sources.length), cut: { sentences: sources.length, first } };
}
