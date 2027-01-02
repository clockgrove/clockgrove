import { decodeCanonicalNode } from "@clockgrove/contracts";
import { sha256Hex, TENDING_USES } from "@clockgrove/kernel";
import { decodeJwt, jwtVerify, SignJWT } from "jose";
import { visitorContexts } from "../attempt-envelope.js";
import { turnHints } from "../play-caller.js";
import { findSensitiveText } from "../sensitive-text.js";
import { requestRefused, SharedRefusal } from "./accepted.js";
import { withPassage } from "./passage.js";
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
  end?: number;
  confirm?: string;
  act?: Fields;
  ticket?: string;
  retry?: string;
  direct?: { action: string; toolId?: unknown; targetId?: unknown };
  sentence?: string;
  seed?: string;
};

async function sign(state: Resume, subject: string, secret: string) {
  return (
    CONFIRM +
    "." +
    (await new SignJWT(state)
      .setProtectedHeader({ alg: "HS256", typ: CONFIRM })
      .setSubject(subject)
      .sign(encoder.encode(secret)))
  );
}

// Only read words already present in a server-issued retry. The ordinary retry path
// still verifies the command, expiry, membership and destination before submitting it.
function retryWords(retry: string) {
  const bytes = decodeJwt(retry).bytes;
  if (typeof bytes !== "string") return;
  const command = message(decodeCanonicalNode(JSON.parse(bytes).command));
  if (command?.type !== "visitor.referee") return;
  return message(command.payload);
}

function playedChoice(choice?: Fields) {
  if (!choice) return;
  const { kind, ...fields } = choice;
  if (TENDING_USES.some((use) => use === kind)) return { kind: "use", use: kind, ...fields };
  if (["pickup", "drop", "give"].includes(String(kind)))
    return {
      kind: "carry",
      act: kind,
      thingId: choice.objectId,
      ...(typeof choice.to === "string" && { toId: choice.to }),
    };
  return choice;
}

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
  const { key, action, retry, ticket, confirm } = given;
  const attempt = message(action);
  let words = attempt?.kind === "attempt" ? attempt.text : given.words;
  if (
    [given.words, action, retry].filter((value) => value !== undefined).length !== 1 ||
    (action !== undefined && attempt?.kind !== "attempt") ||
    (given.words === undefined &&
      (confirm !== undefined || given.toolId !== undefined || given.targetId !== undefined))
  )
    return invoke(context, given);
  let token = String(given.token);
  let { toolId, targetId } = given;
  const secret = context.shared.retrySecret;
  const identity = () => digest([token, context.member?.subject]);
  let resume: Resume | undefined;
  const sentence = () => resume?.sentence ?? digest([words, toolId, targetId]);
  const subject = () => digest([identity(), sentence()]);
  const supplied = retry ?? confirm ?? attempt?.confirm ?? ticket;
  if (typeof supplied === "string" && supplied.startsWith(CONFIRM + ".")) {
    try {
      if (!secret) throw new Error();
      const saved = await continuation(supplied, secret, retry ? identity() : subject());
      if (retry) {
        if (!saved.retry) throw new Error();
        const payload = saved.direct ?? retryWords(saved.retry);
        words = payload?.action;
        toolId = payload?.toolId;
        targetId = payload?.targetId;
      } else if (ticket === supplied ? !saved.ticket : !saved.confirm) throw new Error();
      resume = saved;
    } catch {
      throw new SharedRefusal({
        ok: false,
        status: 422,
        error: "invalid-input",
        reason: "This continuation does not match the player's act.",
      });
    }
  }
  if (typeof words !== "string") return invoke(context, given);
  const base = resume?.retry ? resume.start : 0;
  const results: Fields[] = [];
  const feed: Fields = {};
  let start = resume?.start ?? 0;
  let fresh = false;
  let arriving = false;
  let seed = resume?.seed ?? (typeof key === "string" ? digest(key) : undefined);
  for (let position = resume?.position ?? 1; ; position++) {
    const remaining = words.slice(start - base);
    const current = resume?.position === position ? resume : undefined;
    const args = current?.retry
      ? { token, retry: current.retry }
      : position === 1 && !resume
        ? given
        : {
            token,
            ...(seed && { key: digest([CONFIRM, seed, position]) }),
            ...(current?.ticket && { ticket: current.ticket }),
            ...(current?.act
              ? { action: { ...current.act, confirm: current.confirm } }
              : {
                  words: remaining,
                  ...(toolId !== undefined && { toolId }),
                  ...(targetId !== undefined && { targetId }),
                  ...(current?.confirm && { confirm: current.confirm }),
                }),
          };
    let step: Answer;
    try {
      if (arriving) {
        // The departure's world reaction normally waits for this turn's answer.
        // Release it now or arrival and the next act wait for each other.
        await turnHints.getStore()?.flush();
        // Ask for the world as well as the scene so the bounded read waits for delivery.
        await context.shared.lookAt(
          token,
          await context.shared.authorizedScope(token),
          undefined,
          undefined,
          undefined,
          () => {},
        );
      }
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
      current?.end ??
      (typeof offset === "number" && offset > 0 && offset < remaining.length
        ? start + offset
        : base + words.length);
    delete outcome.nextAct;
    const more = end < base + words.length;
    if (secret && typeof outcome.retry === "string") {
      // A referee retry already carries the suffix. A confirmed direct command
      // carries only its operands, so preserve the known boundary and words here.
      const direct = retryWords(outcome.retry)
        ? undefined
        : { action: remaining, toolId, targetId };
      if (direct && position === 1 && !more && !current?.end) return step;
      if (
        direct &&
        [remaining, toolId, targetId].some(
          (value) => typeof value === "string" && findSensitiveText(value).length > 0,
        )
      ) {
        delete outcome.retry;
        outcome.reason =
          "This text cannot be kept for a retry. Look before trying again. This act may have happened.";
      } else {
        seed ??= digest(outcome.retry);
        outcome.retry = await sign(
          {
            position,
            start,
            seed,
            sentence: sentence(),
            retry: outcome.retry,
            ...(direct && { direct, end }),
          },
          identity(),
          secret,
        );
      }
    }
    if (position === 1 && !more && !current?.end) return step;
    const part = words.slice(start - base, end - base).trim();
    const stopped = outcome.status !== "committed" && outcome.status !== "waiting";
    if (outcome.code === "confirmation-required" && typeof outcome.confirm === "string" && secret) {
      const act = playedChoice(message(message(outcome.ruling)?.act));
      outcome.confirm = await sign(
        {
          position,
          start,
          end,
          confirm: outcome.confirm,
          seed: digest(outcome.confirm),
          ...(act && outcome.confirm.endsWith(":act") && { act }),
        },
        subject(),
        secret,
      );
    }
    if ((outcome.code === "personal-details" || outcome.code === "abuse") && secret) {
      for (const field of ["confirmation", "correction"]) {
        const held = outcome[field];
        if (typeof held === "string")
          outcome[field] = await sign(
            { position, start, end, ticket: held, seed: seed ?? digest(held) },
            subject(),
            secret,
          );
      }
    }
    results.push({ position, words: part, outcome });
    for (const field of ["items", "perceived", "speech"]) {
      const list = answered[field];
      if (Array.isArray(list))
        feed[field] = [...(Array.isArray(feed[field]) ? feed[field] : []), ...list];
    }
    if (stopped || !more || position === LIMIT)
      return {
        fresh,
        answered: {
          ...answered,
          ...feed,
          ...(token !== given.token && { token }),
          results,
          ...(stopped && { stoppedAt: position }),
          ...(more && { untried: words.slice(end - base) }),
        },
      };
    const passed = await withPassage(context, token, answered);
    arriving = passed !== answered;
    if (typeof passed.token === "string") token = passed.token;
    // The next command needs the partition revision after this act.
    visitorContexts.delete(context.shared.observe);
    start = end;
  }
}
