import { MEDIA_REFUSAL_SENTENCES } from "@clockgrove/contracts";

/** Only fixed admission and factory outcomes can reach the shelf, owner report or local log. */
const causes = {
  off: "off",
  budget: "depleted",
  unqualified: "unavailable",
  failed: "unavailable",
  unmarked: "check-failed",
  mismatch: "check-failed",
  "cant-tell": "check-failed",
  check: "check-failed",
  unclear: "check-failed",
  timeout: "timeout",
  overflow: "overflow",
  dark: "dark",
  unchanged: "unchanged",
  invalid: "unavailable",
  nothing: "nothing",
  superseded: "superseded",
  short: "short",
  "no-radio": "off",
  "no-sounds": "off",
  branch_stopped: "unavailable",
  preview_model_budget_exhausted: "depleted",
  usage_admission_refused: "unavailable",
  usage_admission_unavailable: "unavailable",
  usage_budget_exhausted: "depleted",
  usage_budget_unknown: "unavailable",
  world_mode_paused: "unavailable",
  world_mode_restricted: "unavailable",
  busy: "busy",
  key: "not-configured",
  credit: "depleted",
  rate: "unavailable",
  "not-configured": "not-configured",
  cancelled: "unavailable",
  provider: "unavailable",
  output: "unavailable",
  quiet: "quiet",
} as const;

export type MakingCause = keyof typeof causes;

export function makingCause(value: unknown): MakingCause {
  return typeof value === "string" && Object.hasOwn(causes, value)
    ? (value as MakingCause)
    : "failed";
}

/** Hook refusals may append a private explanation after the code. */
export function admissionCause(cause: string) {
  return makingCause(cause.split(":", 1)[0]);
}

export function playerReason(value: unknown) {
  return causes[makingCause(value)];
}

const sentences = {
  client_cannot: MEDIA_REFUSAL_SENTENCES.client_cannot,
  not_granted: MEDIA_REFUSAL_SENTENCES.not_granted,
  world_disallows: MEDIA_REFUSAL_SENTENCES.world_disallows,
  pending: "The world is still making it.",
  off: "This world has turned it off.",
  depleted: "There are none left for now. Try again later.",
  unavailable: "It isn't available just now.",
  timeout: "The world took too long.",
  "check-failed": "The result didn't pass its check.",
  "not-configured": "This world hasn't set it up yet.",
  overflow: "This scene is too large to paint or read back in full.",
  dark: "It is dark.",
  unchanged: "The scene hasn't changed.",
  nothing: "There is nothing to show.",
  superseded: "A newer request took its place.",
  short: "A strip needs at least three moments you perceived.",
  busy: "The world is busy.",
  quiet: "There is nothing to hear.",
};

export function notice(label: string, reason: keyof typeof sentences, sentence?: string) {
  const explanation = sentence ?? sentences[reason];
  return { type: "text" as const, text: `${label} unavailable. ${explanation}`, _meta: { reason } };
}
