import { validSpeechText } from "@clockgrove/application";
import type { Narrator } from "@clockgrove/contracts";
import { GUEST_TALK_ROUTE } from "../../guest-shared.js";
import { playChecks } from "../../play-caller.js";
import type { GuestFamily, GuestTalk } from "../family.js";
import { withReceipt } from "../outcomes.js";
import { type Fields, list, message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    speech: true;
  }
  interface GuestLook {
    readonly residents?: readonly {
      readonly id: unknown;
      readonly name: unknown;
      readonly silent?: true;
    }[];
    /** The voices the pack offers whoever tells the story, and the usual one. */
    readonly narrator?: Narrator;
  }
}

/** The runtime's own speech rule, answered as its refusal rather than an owner failure. */
const refuse = (payload: Fields) =>
  validSpeechText(payload.text)
    ? undefined
    : {
        status: "refused",
        code: "invalid-speech",
        reason: "Speech is 1 to 512 well-formed characters, not only spaces.",
      };

/** What a resident said and did in answer to a guest. */
function answered(talkId: string, resident: Fields, answer: Fields): Fields {
  const reply = message(answer.reply);
  return {
    status: "committed",
    changeNumber: answer.changeNumber,
    revision: answer.revision,
    talkId,
    ...(answer.referral !== undefined && { referral: answer.referral }),
    reply: reply
      ? {
          speaker: resident,
          text: reply.text,
          // How they know each thing they said about the world.
          ...(reply.sources !== undefined && { sources: reply.sources }),
        }
      : null,
    ...(answer.code !== undefined && { code: answer.code }),
    ...(answer.reason !== undefined && { reason: answer.reason }),
    ...(answer.act !== undefined && { act: answer.act }),
    ...(answer.disclosure !== undefined && { disclosure: answer.disclosure }),
  };
}

const say: GuestTalk["say"] = async (
  play,
  token,
  scope,
  resident,
  text,
  talkId = playChecks()?.commandId ?? crypto.randomUUID(),
) => {
  const said = { version: 1, ...scope, actorId: resident.id, messageId: talkId, text };
  const { status, body, unanswered, refusal } = await play.ask(GUEST_TALK_ROUTE, token, said);
  const answer = message(body);
  if (status === 200 && answer?.said !== undefined)
    return play.observed(
      token,
      scope,
      withReceipt(answered(talkId, resident, answer), {}, message(answer.said)?.commandId),
      // Words that were not said are not told back as said.
      answer.said === null ? undefined : "visitor.say",
      { text, resident: resident.name },
    );
  if (unanswered)
    return play.observed(token, scope, {
      status: "pending",
      code: "talk-unanswered",
      ...(answer?.referral !== undefined && { referral: answer.referral }),
      talkId,
      reason:
        "They have not answered yet. Send the same words again with this talkId for their answer.",
    });
  return play.observed(token, scope, refusal());
};

function gesture(text: string) {
  const verb = /^(wave|nod|smile|laugh|shrug|bow|point|grin|wink|frown)s?\b/iu.exec(text);
  if (!verb) return text;
  const rest = text.slice(verb[0].length);
  // Longer phrases may need changes to pronouns or additional verbs.
  if (!/^(?: then| (?:at|to) \p{Lu}[\p{L}\p{M}'’-]*)?[.!?]?$/u.test(rest)) return text;
  return `You ${verb[1]!.toLowerCase()}${rest}${/[.!?]$/u.test(text) ? "" : "."}`;
}

export const speechGuestFamily: GuestFamily<"speech"> = {
  id: "speech",
  look: {
    fields: {
      narrator: { order: 69, value: ({ narrator }) => narrator as Narrator | undefined },
      residents: {
        order: 70,
        value(seen) {
          const residents = list(seen.residents).map(({ id, name, proper, article, silent }) => ({
            id,
            name,
            proper,
            article,
            kind: "inhabitant",
            ...(silent === true && { silent: true as const }),
          }));
          return residents.length > 0 ? residents : undefined;
        },
      },
    },
    actions: [
      { order: 20, actions: () => [{ kind: "say" }] },
      { order: 40, actions: () => [{ kind: "emote" }] },
      {
        order: 50,
        actions: (seen) => list(seen.people).map(({ id }) => ({ kind: "whisper", personId: id })),
      },
      {
        order: 60,
        actions: (seen) =>
          list(seen.residents).flatMap(({ id, silent }) =>
            silent ? [] : { kind: "talk", personId: id },
          ),
      },
    ],
  },
  commands: {
    "visitor.say": {
      refuse,
      seen({ payload }, _outcome, look) {
        const listener =
          payload?.resident ??
          (payload?.to && look.people.find(({ id }) => id === payload.to)?.name);
        return listener
          ? `You said to ${listener}: ${payload?.text}`
          : `You said: ${payload?.text}`;
      },
    },
    "visitor.emote": { refuse, seen: ({ payload }) => gesture(String(payload?.text)) },
    "visitor.whisper": {
      refuse,
      unlisted: "That is not someone the current look lists. Look again and use one of its ids.",
      told: ({ payload, listener }) => `You whispered to ${listener}: ${payload?.text}`,
      seen({ payload }, _outcome, look) {
        const listener = [...look.people, ...(look.residents ?? [])].find(
          ({ id }) => id === payload?.to,
        );
        return `You whispered to ${listener?.name ?? "someone"}: ${payload?.text}`;
      },
    },
  },
  answered({ value }) {
    const talked = message(value.talked);
    const answer = message(talked?.answer);
    if (!talked || !answer) return undefined;
    // A retry replays the attempt that began the talk, so it needs no talk id of its own.
    const {
      talkId: _talkId,
      status: _status,
      ...told
    } = answered("", message(talked.resident)!, answer);
    return told;
  },
  talk: {
    unlisted: "That is not a resident the current look lists. Look again and use one of its ids.",
    refuse,
    say,
  },
};
