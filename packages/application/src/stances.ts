import {
  guardedSubjects,
  hearingReceipt,
  hearSubjects,
  type StancesAnswered,
  type StancesHeard,
  type StancesPolicy,
  type StancesState,
  stanceReading,
} from "@clockgrove/domain";
import { type CanonicalNode, decodeCanonicalNode } from "./canonical-node.js";
import type { WorldCommandResult } from "./world-command/types.js";

export function storedHearing(value: unknown): StancesHeard | undefined {
  return hearingReceipt.safeParse(value).data;
}

/** Who speaks to a character, what of its declared subjects they raise, and the message it was in. */
export interface StanceAsked {
  readonly actorId: string;
  readonly speaker: { readonly principalId: string; readonly personaId: string };
  readonly heard: StancesHeard;
  readonly sessionId: string;
  readonly messageId: string;
  /** Another reply stands in for the character's, so it hears what was said and says nothing. */
  readonly silent: boolean;
}

/**
 * What an installed pack's stances make of a message to `actorId`: the subjects it raises, if any, and
 * those the character does not tell now, by `states`, the stances as each part of the world holds them.
 */
export function stancesOnMessage(
  /** `stances` of the world's behaviour policy, checked when the pack was installed. */
  policy: unknown,
  states: readonly CanonicalNode[],
  actorId: string,
  text: string,
): {
  readonly heard: StancesHeard | undefined;
  readonly reading: ReturnType<typeof stanceReading>;
  readonly guarded: ReturnType<typeof guardedSubjects>;
} {
  const installed = (policy ?? undefined) as StancesPolicy | undefined;
  const ended = states.flatMap((node) => (decodeCanonicalNode(node) as StancesState).ended);
  return {
    get reading() {
      return stanceReading(installed, actorId, text);
    },
    heard: hearSubjects(installed, actorId, text),
    guarded: guardedSubjects(installed, { ended }, actorId),
  };
}

/** The subjects a stored prompt was marked with: rules answer that turn, and no model reads it. */
export function stancesInPrompt(prompt: string): StancesHeard | undefined {
  try {
    return (JSON.parse(prompt.split("\n", 1)[0]!) as { stances?: StancesHeard }).stances;
  } catch {
    return undefined;
  }
}

/** What a character said by its stances, or undefined when the world refused the act. */
export function stanceLines({ events }: Pick<WorldCommandResult, "events">): string | undefined {
  const recorded = events.find(({ type }) => type === "social.answered")?.payload as
    | { readonly kernelEvent: CanonicalNode }
    | undefined;
  if (recorded === undefined) return undefined;
  const { payload } = decodeCanonicalNode(recorded.kernelEvent) as { payload: StancesAnswered };
  return payload.answers.map(({ said }) => said.words).join(" ");
}
