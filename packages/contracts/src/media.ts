import { sentenceName } from "./names.js";
import { array, ContractDecodeError, exactKeys, freeze, literal, record } from "./validation.js";

/** The media kinds a world may allow and a game may grant a visitor. */
export const MEDIA_KINDS = [
  "picture",
  "ambient_sound",
  "voice",
  "comic_strip",
  "gazette",
  "video",
] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

/** What a client says it can present. An app that says nothing gets `text`. */
export const CLIENT_PRESENTS = ["pictures", "sound", "both", "text"] as const;
export type ClientPresents = (typeof CLIENT_PRESENTS)[number];

/**
 * The largest file a tool's answer carries. Decision: 5 MB once in base64, about the largest picture
 * AI apps read; more, and the app could drop the answer with its words.
 */
export const MAX_SHOWN_BYTES = 3_750_000;

/**
 * The other forms an app says it does well: it presents `choices`, and it takes `descriptions`, one
 * with every picture. They name what an app can show, never which app it is.
 */
export const CLIENT_FORMS = ["choices", "descriptions"] as const;
export type ClientForm = (typeof CLIENT_FORMS)[number];

/** What each kind needs the app to present. */
export const MEDIA_NEEDS: Readonly<Record<MediaKind, "pictures" | "sound" | "both">> = freeze({
  picture: "pictures",
  ambient_sound: "sound",
  voice: "sound",
  comic_strip: "pictures",
  gazette: "pictures",
  video: "both",
});

/** Whether an app that presents `presents` can show a kind. */
export function canPresent(presents: ClientPresents, kind: MediaKind): boolean {
  const needs = MEDIA_NEEDS[kind];
  return presents === "both" || (presents !== "text" && needs === presents);
}

/** Why a kind is refused, in the order the gates apply: the first that fails is named. */
export const MEDIA_DENIAL_REASONS = [
  "world_disallows",
  "not_granted",
  "client_cannot",
  "budget_spent",
] as const;
export type MediaDenialReason = (typeof MEDIA_DENIAL_REASONS)[number];

/** A plain sentence for the player per reason, naming the next step where there is one. */
export const MEDIA_REFUSAL_SENTENCES: Readonly<Record<MediaDenialReason, string>> = freeze({
  world_disallows: "This world doesn't offer this kind of media, so it comes to you in words.",
  not_granted: "Your game hasn't given you this kind of media yet, so it comes to you in words.",
  client_cannot:
    "Your app can't show this kind of media, so it comes to you in words. Open the world in an app that can, and it shows there.",
  budget_spent:
    "This world has used up its media budget for now, so it comes to you in words. Try again later.",
});

export type MediaEntitlement =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: MediaDenialReason };
export type MediaEntitlements = Readonly<Record<MediaKind, MediaEntitlement>>;

/** What decides a visitor's media besides the world's list and the token's grant. */
export interface MediaGates {
  /** What the visitor's app presents; `text` when it said nothing. */
  readonly presents: ClientPresents;
  /** Whether the owner's media budget is spent. */
  readonly budgetSpent: boolean;
}

/**
 * A kind is allowed only when the world allows it, the token grants it, the app can present it
 * and the budget is not spent; a grant never widens the world.
 */
export function mediaEntitlements(
  allowed: readonly MediaKind[],
  granted: readonly MediaKind[] | undefined,
  gates: MediaGates,
): MediaEntitlements {
  const entry = (kind: MediaKind): MediaEntitlement =>
    freeze<MediaEntitlement>(
      !allowed.includes(kind)
        ? { allowed: false, reason: "world_disallows" }
        : !granted?.includes(kind)
          ? { allowed: false, reason: "not_granted" }
          : !canPresent(gates.presents, kind)
            ? { allowed: false, reason: "client_cannot" }
            : gates.budgetSpent
              ? { allowed: false, reason: "budget_spent" }
              : { allowed: true },
    );
  return freeze(
    Object.fromEntries(MEDIA_KINDS.map((kind) => [kind, entry(kind)])) as Record<
      MediaKind,
      MediaEntitlement
    >,
  );
}

/** A list of distinct known media kinds. */
export function decodeMediaKinds(value: unknown, path: string): readonly MediaKind[] {
  const kinds = array(value, path, (item, itemPath) => literal(item, MEDIA_KINDS, itemPath));
  if (new Set(kinds).size !== kinds.length)
    throw new ContractDecodeError(path, "duplicate media kind");
  return kinds;
}

/** A list of distinct known forms. */
export function decodeClientForms(value: unknown, path: string): readonly ClientForm[] {
  const forms = array(value, path, (item, itemPath) => literal(item, CLIENT_FORMS, itemPath));
  if (new Set(forms).size !== forms.length) throw new ContractDecodeError(path, "duplicate form");
  return forms;
}

/** Every media kind's entitlement, as the Settings read reports it. */
export function decodeMediaEntitlements(value: unknown, path: string): MediaEntitlements {
  const input = record(value, path);
  exactKeys(input, MEDIA_KINDS, [], path);
  const entry = (kind: MediaKind): MediaEntitlement => {
    const at = `${path}.${kind}`;
    const e = record(input[kind], at);
    if (e.allowed === true) {
      exactKeys(e, ["allowed"], [], at);
      return freeze({ allowed: true });
    }
    if (e.allowed !== false) throw new ContractDecodeError(`${at}.allowed`, "expected a boolean");
    exactKeys(e, ["allowed", "reason"], [], at);
    return freeze({
      allowed: false,
      reason: literal(e.reason, MEDIA_DENIAL_REASONS, `${at}.reason`),
    });
  };
  return freeze(
    Object.fromEntries(MEDIA_KINDS.map((kind) => [kind, entry(kind)])) as Record<
      MediaKind,
      MediaEntitlement
    >,
  );
}

/** Only fixed gateway categories cross the factory boundary. */
export type MediaProviderRefusal = "credit" | "key" | "rate";

/** Discard unexpected values without retaining gateway data. */
export function mediaProviderRefusal(value: unknown): MediaProviderRefusal | undefined {
  return value === "credit" || value === "key" || value === "rate" ? value : undefined;
}

/** Owner and author guidance. Never interpolate provider response text. */
export function mediaProviderMessage(value: unknown) {
  switch (mediaProviderRefusal(value)) {
    case "credit":
      return "Vercel AI Gateway has no credit. Add credit to resume making media.";
    case "key":
      return "Vercel AI Gateway refused the key. Check its permissions or replace it.";
    case "rate":
      return "Vercel AI Gateway reached its rate limit. Wait a while before trying again.";
    case undefined:
      return undefined;
  }
}

export interface LightSource {
  readonly name: string;
  readonly article?: string;
  readonly lit?: boolean;
}

export type PictureLight = "daylight" | "lantern" | "dark" | "ambient" | "illuminated";

export const pictureLightWords: Record<PictureLight, string> = {
  ambient: "in ambient light",
  illuminated: "in the light",
  daylight: "in daylight",
  lantern: "by lantern light",
  dark: "in the dark",
};

/** A living look may name the light, or leave it to a visible source. */
export function pictureLighting({
  living,
  light,
  lightWords,
  inventory,
  look,
}: {
  readonly living?: true;
  readonly light: PictureLight;
  readonly lightWords?: string;
  readonly inventory?: readonly LightSource[];
  readonly look:
    | { readonly ok: false }
    | { readonly ok: true; readonly entities: readonly LightSource[] };
}) {
  if (!living || light === "dark" || !look.ok) return {};
  if (lightWords) return { lightWords };
  if (light !== "illuminated") return {};
  const source = inventory?.find((item) => item.lit) ?? look.entities.find((item) => item.lit);
  return { lightWords: source ? `by the light of ${sentenceName(source)}` : "in the light" };
}
