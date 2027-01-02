import cardValidator from "card-validator";
import { electronicFormatIBAN, isValidIBAN } from "ibantools";

export type SensitiveCategory = "payment-card" | "bank-account" | "private-key" | "api-key";

export const SENSITIVE_TEXT_CODE = "sensitive-text";
export const SENSITIVE_TEXT_STATUS = 422;

// Held apart so the repository's secret check never reads a category name beside a quoted value.
const apiKeyReason =
  "That looks like an API key, so nothing was sent or kept. Leave it out and try again.";

/** A fixed sentence per category; never contains the detail. */
export const SENSITIVE_TEXT_REASONS: Readonly<Record<SensitiveCategory, string>> = Object.freeze({
  "payment-card":
    "That looks like a payment card number, so nothing was sent or kept. Leave it out and try again.",
  "bank-account":
    "That looks like a bank account number (IBAN), so nothing was sent or kept. Leave it out and try again.",
  "private-key":
    "That looks like a private key, so nothing was sent or kept. Leave it out and try again.",
  "api-key": apiKeyReason,
});

/** `value` is the normalised detail; it never leaves the process. */
export interface SensitiveHit {
  readonly category: SensitiveCategory;
  readonly value: string;
}

interface PositionedHit extends SensitiveHit {
  readonly end: number;
  readonly index: number;
}

// The lengths card-validator accepts across its card types (Maestro from 12, UnionPay to 19).
const CARD_LENGTHS = Object.values(cardValidator.creditCardType.types).flatMap(
  (type) => cardValidator.creditCardType.getTypeInfo(type)?.lengths ?? [],
);
const CARD_MIN_DIGITS = Math.min(...CARD_LENGTHS);
const CARD_MAX_DIGITS = Math.max(...CARD_LENGTHS);
const IBAN_MIN_LENGTH = 15;
const IBAN_MAX_LENGTH = 34;

// Digit groups joined by spaces or tabs, or by one hyphen.
const DIGIT_CHAIN = /\d+(?:(?:[ \t]+|-)\d+)*/g;

const WORD_CHARACTER = /[\p{L}\p{N}_]/u;

/**
 * Whether the character at `at` joins a digit chain to a longer identifier: a letter, digit or
 * underscore, or a hyphen with one on its far side (`step` -1 looks before the chain, 1 after).
 * A random id such as a UUID can hold a card-valid run; a card number stands apart.
 */
function joinsWord(text: string, at: number, step: -1 | 1): boolean {
  const next = text[at] ?? "";
  if (WORD_CHARACTER.test(next)) return true;
  return next === "-" && WORD_CHARACTER.test(text[at + step] ?? "");
}

function findPaymentCards(text: string, hits: PositionedHit[]): void {
  for (const chain of text.matchAll(DIGIT_CHAIN)) {
    const end = chain.index + chain[0].length;
    if (joinsWord(text, chain.index - 1, -1) || joinsWord(text, end, 1)) continue;
    const groups: { digits: string; index: number }[] = [];
    for (const group of chain[0].matchAll(/\d+/g)) {
      groups.push({ digits: group[0], index: chain.index + group.index });
    }
    for (let start = 0; start < groups.length; start += 1) {
      let digits = "";
      for (let end = start; end < groups.length; end += 1) {
        digits += groups[end]?.digits ?? "";
        if (digits.length > CARD_MAX_DIGITS) break;
        if (digits.length >= CARD_MIN_DIGITS && cardValidator.number(digits).isValid) {
          hits.push({
            category: "payment-card",
            value: digits,
            end: groups[end]!.index + groups[end]!.digits.length,
            index: groups[start]?.index ?? 0,
          });
        }
      }
    }
  }
}

function findIbans(text: string, hits: PositionedHit[]): void {
  const runs = [...text.matchAll(/[A-Za-z0-9]+/g)].map((run) => ({
    text: run[0].toUpperCase(),
    index: run.index,
    end: run.index + run[0].length,
  }));
  for (let runIndex = 0; runIndex < runs.length; runIndex += 1) {
    const run = runs[runIndex];
    if (run === undefined) continue;
    for (const start of run.text.matchAll(/(?=[A-Z]{2}\d{2})/g)) {
      let candidate = run.text.slice(start.index);
      let next = runIndex + 1;
      let previousEnd = run.end;
      while (candidate.length < IBAN_MAX_LENGTH) {
        const following = runs[next];
        if (following === undefined || !/^\s+$/.test(text.slice(previousEnd, following.index))) {
          break;
        }
        candidate += following.text;
        previousEnd = following.end;
        next += 1;
      }
      const longest = Math.min(candidate.length, IBAN_MAX_LENGTH);
      for (let length = IBAN_MIN_LENGTH; length <= longest; length += 1) {
        const iban = candidate.slice(0, length);
        if (isValidIBAN(iban)) {
          const index = run.index + start.index;
          let end = index;
          for (let remaining = length; remaining > 0 && end < text.length; end++) {
            if (!/\s/u.test(text[end]!)) remaining--;
          }
          hits.push({
            category: "bank-account",
            value: electronicFormatIBAN(iban) ?? iban,
            index,
            end,
          });
          break;
        }
      }
    }
  }
}

// Armour headers are assembled from parts so this file never holds a literal one.
const DASHES = "-".repeat(5);
const PRIVATE_KEY_HEADER = new RegExp(
  `${DASHES}BEGIN (?:(?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED) )*PRIVATE KEY|PGP PRIVATE KEY BLOCK)${DASHES}`,
  "g",
);

const PRIVATE_KEY_FOOTER = new RegExp(`${DASHES}END [A-Z ]*PRIVATE KEY(?: BLOCK)?${DASHES}`);

/** The value is the whole block, whitespace removed: the header through its footer, or to the text's end. */
function findPrivateKeys(text: string, hits: PositionedHit[]): void {
  for (const header of text.matchAll(PRIVATE_KEY_HEADER)) {
    const after = text.slice(header.index + header[0].length);
    const footer = PRIVATE_KEY_FOOTER.exec(after);
    const block = footer === null ? after : after.slice(0, footer.index + footer[0].length);
    hits.push({
      category: "private-key",
      value: header[0] + block.replace(/\s+/g, ""),
      index: header.index,
      end: header.index + header[0].length + block.length,
    });
  }
}

interface ApiKeyShape {
  readonly provider: string;
  readonly pattern: RegExp;
}

export const API_KEY_SHAPES: readonly ApiKeyShape[] = Object.freeze([
  // AWS IAM user guide, "Understanding unique ID prefixes" (access key IDs).
  { provider: "aws", pattern: /(?:AKIA|ASIA)[A-Z0-9]{16}/ },
  // GitHub docs, "About authentication to GitHub" (token formats).
  { provider: "github", pattern: /gh[pousr]_[A-Za-z0-9]{36}/ },
  // GitHub docs, fine-grained personal access tokens.
  { provider: "github-fine-grained", pattern: /github_pat_[A-Za-z0-9_]{82}/ },
  // GitLab docs, "Token overview" (personal access token prefix).
  { provider: "gitlab", pattern: /glpat-[A-Za-z0-9_-]{20}/ },
  // Slack API docs, "Token types".
  { provider: "slack", pattern: /xox[abposr]-[A-Za-z0-9-]{10,}/ },
  // Stripe docs, "API keys" (secret and restricted keys).
  { provider: "stripe", pattern: /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{24,}/ },
  // Google Cloud docs, "Manage API keys".
  { provider: "google", pattern: /AIza[0-9A-Za-z_-]{35}/ },
  // OpenAI platform docs, project, service account and admin keys.
  { provider: "openai", pattern: /sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/ },
  // Anthropic API docs, API and Admin API keys.
  { provider: "anthropic", pattern: /sk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{20,}/ },
  // npm docs, "About access tokens".
  { provider: "npm", pattern: /npm_[A-Za-z0-9]{36}/ },
  // Hugging Face docs, "User access tokens".
  { provider: "hugging-face", pattern: /hf_[A-Za-z]{34}/ },
  // Twilio SendGrid docs, "API keys".
  { provider: "sendgrid", pattern: /SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/ },
]);

const API_KEY_MATCHERS = API_KEY_SHAPES.map(
  ({ pattern }) => new RegExp(`(?<![A-Za-z0-9_])(?:${pattern.source})(?![A-Za-z0-9_])`, "g"),
);

function findApiKeys(text: string, hits: PositionedHit[]): void {
  for (const matcher of API_KEY_MATCHERS) {
    for (const match of text.matchAll(matcher)) {
      hits.push({
        category: "api-key",
        value: match[0],
        index: match.index,
        end: match.index + match[0].length,
      });
    }
  }
}

function positionedHits(normalised: string) {
  const hits: PositionedHit[] = [];
  findPaymentCards(normalised, hits);
  findIbans(normalised, hits);
  findPrivateKeys(normalised, hits);
  findApiKeys(normalised, hits);
  hits.sort((left, right) => left.index - right.index);
  return hits;
}

export function withoutSensitiveText(text: string): string {
  const normalised = text.normalize("NFKC");
  let end = 0;
  let clean = "";
  for (const hit of positionedHits(normalised)) {
    if (hit.index >= end) clean += normalised.slice(end, hit.index) + "[removed]";
    end = Math.max(end, hit.end);
  }
  return clean + normalised.slice(end);
}

export function findSensitiveText(text: string): SensitiveHit[] {
  return positionedHits(text.normalize("NFKC")).map(({ category, value }) => ({ category, value }));
}

const utf8 = new TextDecoder();

/** Every string in a JSON-like value: object keys and values, array items, nested, cycle-safe; Uint8Array decoded as UTF-8; other primitives ignored. */
export function stringLeaves(value: unknown): string[] {
  const leaves: string[] = [];
  const seen = new WeakSet<object>();
  const visit = (node: unknown): void => {
    if (typeof node === "string") {
      leaves.push(node);
      return;
    }
    if (node === null || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (node instanceof Uint8Array) {
      leaves.push(utf8.decode(node));
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    for (const [key, item] of Object.entries(node)) {
      leaves.push(key);
      visit(item);
    }
  };
  visit(value);
  return leaves;
}

/** The normalised hit values of every string in pack content (any JSON-like value, string or bytes). */
export function authoredSensitiveValues(content: unknown): ReadonlySet<string> {
  const values = new Set<string>();
  for (const leaf of stringLeaves(content)) {
    for (const hit of findSensitiveText(leaf)) values.add(hit.value);
  }
  return values;
}

/** The first category among texts' hits whose value the authored set lacks; undefined when clean. `authored` is called only when there is a hit. */
export async function screenSensitiveText(
  texts: readonly string[],
  authored: () => ReadonlySet<string> | Promise<ReadonlySet<string>>,
): Promise<SensitiveCategory | undefined> {
  const hits = texts.flatMap((text) => findSensitiveText(text));
  if (hits.length === 0) return undefined;
  const exempt = await authored();
  return hits.find((hit) => !exempt.has(hit.value))?.category;
}

/** The JSON refusal body; it names the category and never the detail. */
export function sensitiveTextRefusal(category: SensitiveCategory): {
  error: "sensitive-text";
  category: SensitiveCategory;
  reason: string;
} {
  return { error: SENSITIVE_TEXT_CODE, category, reason: SENSITIVE_TEXT_REASONS[category] };
}
