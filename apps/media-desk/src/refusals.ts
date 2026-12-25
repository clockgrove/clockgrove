export const REFUSAL_CATEGORIES = [
  "ticket",
  "too-large",
  "unsupported-type",
  "photos-off",
  "not-accepted",
  "sexual-content",
  "bank-card",
  "id-document",
  "personal-text",
  "child",
  "words",
  "no-words",
  "violence",
  "hate",
  "bad-language",
  "edited",
  "check-failed",
  "timeout",
  "budget",
  "busy",
] as const;
export type RefusalCategory = (typeof REFUSAL_CATEGORIES)[number];

/** One fixed plain sentence per category; never names the detail. */
export const REFUSAL_REASONS: Readonly<Record<RefusalCategory, string>> = {
  ticket: "This file came without a valid request from the world, so nothing was kept.",
  "too-large": "This file is too large to send, so nothing was kept.",
  "unsupported-type":
    "This kind of file can't be sent here. Send a photo or a voice recording instead.",
  "photos-off": "Photos can't be accepted right now, so nothing was kept.",
  "not-accepted": "This photo can't be accepted, so it was deleted and nothing was kept.",
  "sexual-content":
    "This file shows or describes nudity or sexual content, so it was deleted and nothing was kept.",
  "bank-card": "This photo shows a bank card, so it was deleted and nothing was kept.",
  "id-document": "This photo shows an identity document, so it was deleted and nothing was kept.",
  "personal-text":
    "This photo shows readable personal details, so it was deleted and nothing was kept.",
  child:
    "This photo shows a child, which this world doesn't allow, so it was deleted and nothing was kept.",
  words: "This file's words included personal details, so it was deleted and nothing was kept.",
  "no-words":
    "We couldn't make out any words in this recording, so it can't be checked. It was deleted and nothing was kept.",
  violence:
    "This file shows or describes violence, which this world doesn't allow, so it was deleted and nothing was kept.",
  hate: "This file shows or says something hateful, which this world doesn't allow, so it was deleted and nothing was kept.",
  "bad-language":
    "This file's words include language this world doesn't allow, so it was deleted and nothing was kept.",
  edited:
    "This recording was edited in a way we can't clean, so save it as a new recording and send that. Nothing was kept.",
  "check-failed": "This file couldn't be checked, so it was deleted and nothing was kept.",
  timeout: "Checking this file took too long, so it was deleted and nothing was kept.",
  budget: "This world has used up its budget for files, so nothing was kept.",
  busy: "Too many files are being checked right now. Please try again in a little while.",
};

export interface Refusal {
  readonly error: "media-refused";
  readonly category: RefusalCategory;
  readonly reason: string;
  readonly appealToken?: string;
}

export function refusal(category: RefusalCategory, appealToken?: string): Refusal {
  const reason = REFUSAL_REASONS[category];
  return appealToken === undefined
    ? { error: "media-refused", category, reason }
    : { error: "media-refused", category, reason, appealToken };
}

export const REFUSAL_STATUS: Readonly<Record<RefusalCategory, number>> = {
  ticket: 401,
  "too-large": 413,
  "unsupported-type": 415,
  "photos-off": 503,
  "not-accepted": 422,
  "sexual-content": 422,
  "bank-card": 422,
  "id-document": 422,
  "personal-text": 422,
  child: 422,
  words: 422,
  "no-words": 422,
  violence: 422,
  hate: 422,
  "bad-language": 422,
  edited: 422,
  "check-failed": 503,
  timeout: 504,
  budget: 402,
  busy: 429,
};
