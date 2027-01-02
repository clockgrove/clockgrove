import { sha256Hex } from "@clockgrove/kernel";
import { jwtVerify, SignJWT } from "jose";
import { requestRefused, SharedRefusal } from "./accepted.js";
import type { GuestToolContext } from "./registry.js";
import { type Fields, message } from "./schema.js";

const encoder = new TextEncoder();

// #3654, including the prefix already completed before a warning.
const LIMIT = 8;
const CONFIRM = "play-words";
const digest = (value: unknown) => sha256Hex(encoder.encode(JSON.stringify(value)));

type Answer = { answered: Fields; fresh: boolean };
type Resume = {
  position: number;
  start: number;
  end: number;
  confirm: string;
  act?: Fields;
};

async function continuation(token: string, secret: string, subject?: string) {
  const { payload } = await jwtVerify(token.slice(CONFIRM.length + 1), encoder.encode(secret), {
    algorithms: ["HS256"],
    typ: CONFIRM,
    ...(subject && { subject }),
  });
  return payload as typeof payload & Resume;
}

/** The place preloads a warning before dispatch. Play checks the subject before using it. */
export async function wordWarning(confirm: string, secret: string) {
  return confirm.startsWith(CONFIRM + ".")
    ? (await continuation(confirm, secret).catch(() => undefined))?.confirm
    : confirm;
}

/** Keep the words out of key storage. Each invocation owns just its own command and answer. */
export async function playWords(
  context: GuestToolContext,
  given: Fields,
  invoke: (context: GuestToolContext, args: Fields) => Promise<Answer>,
): Promise<Answer> {
  const { words, confirm, key, ...rest } = given;
  if (typeof words !== "string" || given.action !== undefined || given.retry !== undefined)
    return invoke(context, given);
  const secret = context.shared.retrySecret;
  const subject = () =>
    digest([rest.token, context.member?.subject, words, rest.toolId, rest.targetId]);
  let resume: Resume | undefined;
  if (typeof confirm === "string" && confirm.startsWith(CONFIRM + ".")) {
    try {
      if (!secret) throw new Error();
      resume = await continuation(confirm, secret, subject());
    } catch {
      throw new SharedRefusal({
        ok: false,
        status: 422,
        error: "invalid-input",
        reason: "This confirmation does not match the warned act.",
      });
    }
  }
  const results: Fields[] = [];
  const feed: Fields = {};
  let start = resume?.start ?? 0;
  let fresh = false;
  for (let position = resume?.position ?? 1; ; position++) {
    const remaining = words.slice(start);
    const stepKey = resume
      ? digest([CONFIRM, resume.confirm, position])
      : position > 1 && typeof key === "string"
        ? digest([CONFIRM, key, position])
        : undefined;
    const args =
      position === 1 && !resume
        ? given
        : {
            ...rest,
            ...(stepKey && { key: stepKey }),
            ...(resume?.position === position && resume.act
              ? { action: { ...resume.act, confirm: resume.confirm } }
              : {
                  words: remaining,
                  ...(resume?.position === position && { confirm: resume.confirm }),
                }),
          };
    let step: Answer;
    try {
      step = await invoke(context, args);
    } catch (error) {
      if (!results.length) throw error;
      const outcome = requestRefused(error)
        ? {
            status: "refused",
            code: error.body.error,
            reason: error.body.reason ?? "The world refused this act.",
          }
        : {
            status: "pending",
            code: "action-unknown",
            reason: key
              ? "Retry the same words with the same key."
              : "Look before trying again. This act may have happened.",
          };
      step = { answered: { outcome }, fresh: false };
    }
    const { answered } = step;
    fresh ||= step.fresh;
    const outcome = message(answered.outcome) ?? {};
    const offset = outcome.nextAct;
    const end =
      resume?.position === position
        ? resume.end
        : typeof offset === "number" && offset > 0 && offset < remaining.length
          ? start + offset
          : words.length;
    if (!resume && position === 1 && end === words.length) return step;
    delete outcome.nextAct;
    const part = words.slice(start, end).trim();
    const stopped = outcome.status !== "committed" && outcome.status !== "waiting";
    if (outcome.code === "confirmation-required" && typeof outcome.confirm === "string" && secret) {
      // A warning by the chosen command needs that named act. A warning by
      // the referee itself needs the same remaining words and its saved pick.
      const choice = message(message(outcome.ruling)?.act);
      const act =
        choice && ["pickup", "drop", "give"].includes(String(choice.kind))
          ? {
              kind: "carry",
              act: choice.kind,
              thingId: choice.objectId,
              ...(typeof choice.to === "string" && { toId: choice.to }),
            }
          : choice;
      const state: Resume = {
        position,
        start,
        end,
        confirm: outcome.confirm,
        ...(act && outcome.confirm.endsWith(":act") && { act }),
      };
      outcome.confirm =
        CONFIRM +
        "." +
        (await new SignJWT(state)
          .setProtectedHeader({ alg: "HS256", typ: CONFIRM })
          .setSubject(subject())
          .sign(encoder.encode(secret)));
    }
    results.push({ position, words: part, outcome });
    for (const field of ["items", "perceived", "speech"]) {
      const list = answered[field];
      if (Array.isArray(list))
        feed[field] = [...(Array.isArray(feed[field]) ? feed[field] : []), ...list];
    }
    if (stopped || end === words.length || position === LIMIT)
      return {
        fresh,
        answered: {
          ...answered,
          ...feed,
          results,
          ...(stopped && { stoppedAt: position }),
          ...(end < words.length && { untried: words.slice(end) }),
        },
      };
    start = end;
  }
}
