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

export type MediaEntitlement =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: "world_disallows" | "not_granted" };
export type MediaEntitlements = { readonly [K in MediaKind]: MediaEntitlement };

const MEDIA_DENIAL_REASONS = ["world_disallows", "not_granted"] as const;

/** A kind is allowed only when the world allows it and the token grants it; a grant never widens the world. */
export function mediaEntitlements(
  allowed: readonly MediaKind[],
  granted: readonly MediaKind[] | undefined,
): MediaEntitlements {
  const entry = (kind: MediaKind): MediaEntitlement =>
    freeze<MediaEntitlement>(
      !allowed.includes(kind)
        ? { allowed: false, reason: "world_disallows" }
        : !granted?.includes(kind)
          ? { allowed: false, reason: "not_granted" }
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
