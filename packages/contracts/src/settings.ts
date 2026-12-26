import { type BringingView, decodeBringingView } from "./bringing.js";
import { type BrowserScope, decodeBrowserScope } from "./browser-protocol.js";
import type { DeliveryConsent } from "./deliveries.js";
import { decodeOpaqueId } from "./ids.js";
import {
  CLIENT_PRESENTS,
  type ClientForm,
  type ClientPresents,
  decodeClientForms,
  decodeMediaEntitlements,
  type MediaEntitlements,
} from "./media.js";
import { decodePrivacyCeiling, type PrivacyCeiling } from "./privacy.js";
import {
  array,
  ContractDecodeError,
  exactKeys,
  literal,
  literalVersion,
  nonNegativeInteger,
  record,
  string,
} from "./validation.js";

export interface SettingsRequest extends BrowserScope {
  readonly version: 1;
}
/** The Settings read: what the caller's app presents, `text` when it says nothing. */
export interface SettingsReadRequest extends SettingsRequest {
  readonly presents?: ClientPresents;
  /** The other forms the app does well; none when it says nothing. */
  readonly forms?: readonly ClientForm[];
}
export interface SettingsTargetRequest extends SettingsRequest {
  readonly actorId: string;
  readonly sessionId: string | null;
}
export interface SettingsView extends SettingsRequest {
  readonly privacyCeiling: PrivacyCeiling;
  readonly safety: {
    readonly rules: readonly "adults-only-free-text-chat"[] | "invalid";
    readonly freeText:
      | { readonly status: "allowed" | "invalid" }
      | {
          readonly status: "refused";
          readonly rule: "adults-only-free-text-chat";
          readonly claim: "ageVerified";
        };
  };
  readonly media: MediaEntitlements;
  /**
   * The world's signed copy of the kinds allowed, for its media desk to check before it makes
   * anything. Present only when the desk is on and some kind is allowed.
   */
  readonly mediaPass?: string;
  /** The forms the caller's app named in this read; absent when it named none. */
  readonly forms?: readonly ClientForm[];
  /** Absent when the world's pack declares nothing about bringing. */
  readonly bringing?: BringingView;
}
export interface DeliveryConsentView extends SettingsTargetRequest {
  readonly consent: DeliveryConsent | null;
}
export interface ActorMuteReadView extends SettingsTargetRequest {
  readonly muted: boolean;
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new ContractDecodeError(path, "expected boolean");
  return value;
}
const scopeKeys = ["version", "tenantId", "worldId", "timelineId", "spaceId"];
function scope(v: Record<string, unknown>): SettingsRequest {
  literalVersion(v.version, 1, "settings.version");
  return {
    version: 1,
    ...decodeBrowserScope({
      tenantId: v.tenantId,
      worldId: v.worldId,
      timelineId: v.timelineId,
      spaceId: v.spaceId,
    }),
  };
}
export function decodeSettingsRequest(value: unknown): SettingsReadRequest {
  const v = record(value, "settings");
  exactKeys(v, scopeKeys, ["presents", "forms"], "settings");
  return { ...scope(v), ...presentation(v) };
}

export type MediaPresentation = Pick<SettingsReadRequest, "presents" | "forms">;

export function decodeGameMediaSettingsRequest(value: unknown): MediaPresentation {
  const v = record(value, "settings");
  exactKeys(v, ["version"], ["presents", "forms"], "settings");
  literalVersion(v.version, 1, "settings.version");
  return presentation(v);
}

function presentation(v: Record<string, unknown>): MediaPresentation {
  return {
    ...("presents" in v
      ? { presents: literal(v.presents, CLIENT_PRESENTS, "settings.presents") }
      : {}),
    ...("forms" in v ? { forms: decodeClientForms(v.forms, "settings.forms") } : {}),
  };
}
function target(v: Record<string, unknown>): SettingsTargetRequest {
  return {
    ...scope(v),
    actorId: decodeOpaqueId(v.actorId, "ObjectId"),
    sessionId: v.sessionId === null ? null : decodeOpaqueId(v.sessionId, "SessionId"),
  };
}
export function decodeSettingsTargetRequest(value: unknown): SettingsTargetRequest {
  const v = record(value, "settings");
  exactKeys(v, [...scopeKeys, "actorId", "sessionId"], [], "settings");
  return target(v);
}
export function decodeSettingsView(value: unknown): SettingsView {
  const v = record(value, "settings");
  exactKeys(
    v,
    [...scopeKeys, "privacyCeiling", "safety", "media"],
    ["mediaPass", "forms", "bringing"],
    "settings",
  );
  const safety = record(v.safety, "settings.safety");
  exactKeys(safety, ["rules", "freeText"], [], "settings.safety");
  const rules =
    safety.rules === "invalid"
      ? "invalid"
      : array(safety.rules, "settings.safety.rules", (v, p) =>
          literal(v, ["adults-only-free-text-chat"] as const, p),
        );
  if (rules !== "invalid" && new Set(rules).size !== rules.length)
    throw new ContractDecodeError("settings.safety.rules", "duplicate rule");
  const f = record(safety.freeText, "settings.safety.freeText");
  const status = literal(
    f.status,
    ["allowed", "invalid", "refused"],
    "settings.safety.freeText.status",
  );
  exactKeys(
    f,
    status === "refused" ? ["status", "rule", "claim"] : ["status"],
    [],
    "settings.safety.freeText",
  );
  const freeText =
    status === "refused"
      ? {
          status,
          rule: literal(f.rule, ["adults-only-free-text-chat"], "settings.safety.freeText.rule"),
          claim: literal(f.claim, ["ageVerified"], "settings.safety.freeText.claim"),
        }
      : { status };
  return {
    ...scope(v),
    privacyCeiling: decodePrivacyCeiling(v.privacyCeiling),
    safety: { rules, freeText },
    media: decodeMediaEntitlements(v.media, "settings.media"),
    ...("mediaPass" in v ? { mediaPass: string(v.mediaPass, "settings.mediaPass") } : {}),
    ...("forms" in v ? { forms: decodeClientForms(v.forms, "settings.forms") } : {}),
    ...("bringing" in v ? { bringing: decodeBringingView(v.bringing, "settings.bringing") } : {}),
  };
}
export function decodeDeliveryConsentView(value: unknown): DeliveryConsentView {
  const v = record(value, "settings");
  exactKeys(v, [...scopeKeys, "actorId", "sessionId", "consent"], [], "settings");
  let consent: DeliveryConsent | null = null;
  if (v.consent !== null) {
    const c = record(v.consent, "settings.consent");
    exactKeys(
      c,
      ["enabled", "timezone", "quietHours", "budgetLimit", "reservedUnits", "version"],
      [],
      "settings.consent",
    );
    let quietHours: DeliveryConsent["quietHours"] = null;
    if (c.quietHours !== null) {
      const q = record(c.quietHours, "settings.consent.quietHours");
      exactKeys(q, ["startMinute", "endMinute"], [], "settings.consent.quietHours");
      const startMinute = nonNegativeInteger(q.startMinute, "quietHours.startMinute");
      const endMinute = nonNegativeInteger(q.endMinute, "quietHours.endMinute");
      // Same local-minute range as validateDeliveryConsent in application/deliveries.ts.
      if (startMinute > 1439 || endMinute > 1439)
        throw new ContractDecodeError("quietHours", "invalid minute");
      quietHours = { startMinute, endMinute };
    }
    const budgetLimit = nonNegativeInteger(c.budgetLimit, "consent.budgetLimit");
    const reservedUnits = nonNegativeInteger(c.reservedUnits, "consent.reservedUnits");
    const version = nonNegativeInteger(c.version, "consent.version");
    if (reservedUnits > budgetLimit || version < 1)
      throw new ContractDecodeError("consent", "invalid budget or version");
    consent = {
      enabled: boolean(c.enabled, "consent.enabled"),
      timezone: string(c.timezone, "consent.timezone"),
      quietHours,
      budgetLimit,
      reservedUnits,
      version,
    };
  }
  const request = target(v);
  if (request.sessionId === null)
    throw new ContractDecodeError("settings.sessionId", "expected session");
  return { ...request, consent };
}
export function decodeActorMuteReadView(value: unknown): ActorMuteReadView {
  const v = record(value, "settings");
  exactKeys(v, [...scopeKeys, "actorId", "sessionId", "muted"], [], "settings");
  return { ...target(v), muted: boolean(v.muted, "settings.muted") };
}
