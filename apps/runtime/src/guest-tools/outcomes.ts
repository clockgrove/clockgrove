import type { GuestCommand, SentCommand } from "./family.js";
import { guestCommands, guestFamilies } from "./listed-families.js";
import { type Fields, list, message, refereeWord } from "./schema.js";

/** A player reads the world's words, never how it rules (a referee, its model or budget). */
export function plain(code: unknown, reason: unknown) {
  if (code === "world_mode_refused" && !reason)
    return "The world's current mode does not allow this action.";
  if (code === "referee-paused")
    return "This world isn't taking free-form words right now. Named actions still work; try one of the actions look lists.";
  if (code === "budget_exceeded" || code === "spend-cap-reached")
    return refereeWord("referee-budget");
  return (
    refereeWord(code) ??
    (typeof reason === "string" && /\b(referee|budget|model)s?\b/iu.test(reason)
      ? refereeWord("referee-unavailable")
      : reason)
  );
}

// Keep receipt facts off the guest answer while a command awaits its matching look.
const receipts = new WeakMap<
  Fields,
  { value: Fields; commandId: unknown; actSentence: boolean; caption: boolean }
>();

export function withReceipt(
  outcome: Fields,
  value: Fields,
  commandId: unknown,
  actSentence = false,
  caption = actSentence ||
    (typeof value.actText === "string" &&
      (value.actText === outcome.text ||
        (value.examined !== undefined &&
          outcome.text === `${value.actText} ${message(value.examined)?.text}`))) ||
    Array.isArray(value.sounds),
) {
  receipts.set(outcome, { value, commandId, actSentence, caption });
  return outcome;
}

export function enrichOutcome(outcome: Fields, fields: Fields) {
  const enriched = { ...outcome, ...fields };
  const receipt = receipts.get(outcome);
  if (receipt)
    receipts.set(
      enriched,
      "text" in fields ? { ...receipt, actSentence: false, caption: false } : receipt,
    );
  return enriched;
}

export function isActSentence(outcome: Fields) {
  return receipts.get(outcome)?.actSentence === true;
}

export function receiptValue(outcome: Fields): Fields {
  return receipts.get(outcome)?.value ?? {};
}

export function receiptId(outcome: Fields) {
  return receipts.get(outcome)?.commandId;
}

export function performedOf(command: GuestCommand | undefined, sent: SentCommand, outcome: Fields) {
  return performedFromReceipt(command, sent, receiptValue(outcome));
}

export function performedFromReceipt(
  command: GuestCommand | undefined,
  sent: SentCommand,
  receipt: Fields,
) {
  if (!command) return;
  const underlying = command.underlying?.(sent, receipt);
  if (underlying)
    return guestCommands
      .get(underlying.type)
      ?.performed?.({ payload: underlying.payload, listener: sent.listener }, receipt);
  return command.performed?.(sent, receipt);
}

/** What a committed command says of its act; one whose `status` is refused is the whole answer. */
export function committedOutcome(
  value: Fields,
  events: readonly Fields[],
  commandId: unknown,
): Fields {
  const { actText = value.actText, ...said }: Fields = Object.assign(
    {
      ...(value.others !== undefined && {
        others: value.others,
        clockChanges: value.clockChanges,
      }),
      ...(value.steppedOutBy !== undefined && { steppedOutBy: value.steppedOutBy }),
    },
    ...guestFamilies.map((family) => family.answered?.({ value, events, plain })),
  );
  if (said.status === "refused") return withReceipt(said, value, commandId);
  const after = typeof value.after === "string";
  const actSentence = after || (typeof actText === "string" && !("text" in said));
  const outcome = {
    status: "committed",
    changeNumber: value.changeNumber,
    revision: value.revision,
    placeId: value.visitorSpaceId,
    ...(value.nextFreeAt !== undefined && { nextFreeAt: value.nextFreeAt }),
    ...said,
    ...(actSentence && { text: after ? value.after : actText }),
    ...(value.endings !== undefined && { endings: value.endings }),
    ...(value.scoreChanges !== undefined && { scoreChanges: value.scoreChanges }),
  };
  // A typed act is answered in words: its sentence is a line of a clip, a chosen act's is not.
  return withReceipt(outcome, value, commandId, actSentence && said.ruling === undefined);
}

/** An act that waits for an earlier one of the player's, in words and as data. */
export function waitingOutcome(id: unknown, { status: _status, ...waiting }: Fields): Fields {
  const { act, someoneElse } = message(waiting.doing) ?? {};
  const doing = typeof act === "string" ? ` (${act.replaceAll("-", " ")})` : "";
  const busy = someoneElse
    ? `Someone this is done with is still busy${doing}.`
    : `You are still busy with an earlier act${doing}.`;
  const { startsInMs: wait } = waiting;
  const when =
    typeof wait === "number"
      ? `can start in about ${Math.max(1, Math.ceil(wait / 1000))} seconds`
      : "can start once time runs here again";
  return {
    status: "waiting",
    id,
    ...waiting,
    text: `${busy} This waits its turn and ${when}. It will be done then, once, without asking again; \`acts\` in a later look or wait says how it turned out.`,
  };
}

/** One of a look's `acts`, told as its call would have been had it not waited. */
export function lookedAct(
  { commandId: id, act, status, value, events, ...rest }: Fields,
  includeEffect: boolean,
): Fields {
  if (status === "committed")
    return enrichOutcome(committedOutcome(message(value) ?? {}, list(events), id), {
      id,
      act,
      ...(includeEffect && rest.performed !== undefined && { performed: rest.performed }),
    });
  if (status !== "refused") return { id, act, status, ...rest };
  return {
    id,
    act,
    status,
    code: rest.code,
    reason: plain(rest.code, rest.reason),
    ...(rest.code === "confirmation-required" && { confirm: id }),
  };
}

const NAMED = [
  "act",
  "use",
  "sense",
  "exit",
  "objectId",
  "thingId",
  "toolId",
  "materialId",
  "containerId",
  "into",
  "target",
  "targetId",
  "characterId",
  "personId",
  "to",
  "toId",
  "from",
  "knowHow",
  "help",
  "plotId",
  "tradeId",
  "gameId",
  "game",
] as const;
/** Decision: longer than any public name or handle, shorter than words someone might write. */
const NAMED_CHARACTERS = 128;

/** What an act was done to and with. What the player said or wrote is never kept with it. */
export function actOperands(action: Fields | undefined): Fields | undefined {
  const kept = NAMED.flatMap((key): [string, string][] => {
    const value = action?.[key];
    return typeof value === "string" && value.length <= NAMED_CHARACTERS ? [[key, value]] : [];
  });
  return kept.length ? Object.fromEntries(kept) : undefined;
}

/** Only the world's act sentence or a listen, never the player's speech or writing. */
export function actCaption(outcome: Fields) {
  if (outcome.status !== "committed" || typeof outcome.text !== "string") return;
  return receipts.get(outcome)?.caption ? outcome.text : undefined;
}

/** Retain only the player-facing result of an immediate or queued act. */
export function historyOutcome(id: string, outcome: Fields) {
  const { status, code, reason, placeId, performed, fastening, endings, scoreChanges } = outcome;
  return status === "refused"
    ? { status, code, reason, refusalId: id }
    : { status, placeId, performed, fastening, endings, scoreChanges, text: actCaption(outcome) };
}

export function actSummary(action: Fields | undefined, id: string, outcome: Fields, retry = false) {
  return {
    kind: String(action?.kind ?? (retry ? "retry" : "attempt")),
    operands: actOperands(action ?? message(message(outcome.ruling)?.act)),
    outcome: historyOutcome(id, outcome),
  };
}
