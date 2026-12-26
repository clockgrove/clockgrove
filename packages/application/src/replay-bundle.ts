import type { PrincipalId, PrivacyClass, StreamId } from "@clockgrove/contracts";
import {
  CANONICAL_ENCODING_VERSION,
  canonicalBytes,
  canonicalSerialize,
  sha256Hex,
} from "@clockgrove/kernel";

import type { ArtifactScope } from "./artifacts.js";
import { CanonicalNodeError, decodeCanonicalNode } from "./canonical-node.js";
import { JOURNAL_EVENT_REGISTRY } from "./event-registry.js";
import type { JournalRangeSource, SequenceRange, TakenBackStretch } from "./journal-reader.js";
import { JournalRangeReader, nextInPlay } from "./journal-reader.js";
import { replayBirth, replayPartition, replayReached } from "./partition-replay.js";
import { plainValue } from "./partition-state.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import type { PartitionSnapshotStore, SnapshotCompatibility } from "./snapshots.js";
import { snapshotCompatibility } from "./snapshots.js";
import { VISITOR_SPEECH } from "./visitor/events.js";
import type { BirthSeedResource, BirthState, DecodeResource } from "./world-birth.js";
import type { WorldPartitionScope } from "./world-command.js";
import type { WorldProvisioningStore } from "./world-provisioning-ports.js";

export const REPLAY_BUNDLE_VERSION = 1;
const BUNDLE_KIND = "clockgrove.replay-bundle";
const EXPORT_PAGE = 2_000n;

export interface ReplayBundleSections {
  /** Lowercase hex SHA-256 of the canonical bytes of each section. */
  readonly birth: string;
  readonly events: string;
  readonly takenBack: string;
  readonly eventCount: number;
}

/** What a bundle claims. Its canonical bytes hash to the bundle ID. */
export interface ReplayBundleManifest {
  readonly scope: ArtifactScope & { readonly streamId: StreamId };
  readonly head: { readonly partitionSequence: bigint };
  readonly compatibility: SnapshotCompatibility;
  /** The classes of the exported events; v1 never redacts, so nothing is omitted. */
  readonly privacy: {
    readonly included: readonly PrivacyClass[];
    readonly omitted: readonly PrivacyClass[];
  };
  readonly expected: { readonly finalStateHash: string };
  readonly sections: ReplayBundleSections;
}

/** The stored birth, with each seed resource's bytes in lowercase hex. */
export interface ReplayBundleBirth {
  readonly birth: BirthState;
  readonly seedResources: readonly (Omit<BirthSeedResource, "bytes"> & {
    readonly bytes: string;
  })[];
  readonly placesPolicy?: { readonly path: string; readonly bytes: string };
}

const hexOf = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const bytesOf = (hex: string): Uint8Array =>
  Uint8Array.from(hex.match(/../gu) ?? [], (pair) => Number.parseInt(pair, 16));

/** Format v1: one partition of one timeline, from its birth through its committed head. */
export interface ReplayBundle {
  readonly manifest: ReplayBundleManifest;
  readonly birth: ReplayBundleBirth;
  /** The partition's stored event bytes in play, sequence 1 through the head, as UTF-8 text. */
  readonly events: readonly string[];
  /** The stretches below the head that an undo took back, lowest first: their events are not here. */
  readonly takenBack: readonly TakenBackStretch[];
}

export interface ReplayBundleExportPorts {
  readonly snapshots: Pick<PartitionSnapshotStore, "readCommitted">;
  /** Reads under the exporting principal's authorization; a hidden row leaves a gap. */
  readonly events: JournalRangeSource;
  readonly birth: Pick<WorldProvisioningStore, "readBirth">;
}

export interface ReplayBundleVerification {
  readonly bundleId: string;
  readonly finalStateHash: string;
  readonly eventsApplied: number;
  readonly coveredPartitionSequence: bigint;
  readonly privacy: ReplayBundleManifest["privacy"];
}

export type ReplayBundleIntegrityReason = "malformed" | "section-hash" | "final-state" | "privacy";

/** The bundle is not format v1, a section does not hash to its manifest, or replay disagrees with it. */
export class ReplayBundleIntegrityError extends Error {
  constructor(
    readonly reason: ReplayBundleIntegrityReason,
    options?: ErrorOptions,
  ) {
    super(`replay bundle failed verification (${reason})`, options);
    this.name = "ReplayBundleIntegrityError";
  }
}

/** The bundle was written under a different compatibility set than this verifier's. */
export class ReplayBundleIncompatibleError extends Error {
  constructor(readonly field: keyof SnapshotCompatibility) {
    super(`replay bundle is incompatible: ${field}`);
    this.name = "ReplayBundleIncompatibleError";
  }
}

export function replayBundleSections({
  birth,
  events,
  takenBack,
}: Omit<ReplayBundle, "manifest">): ReplayBundleSections {
  return {
    birth: sha256Hex(canonicalBytes(birth)),
    events: sha256Hex(canonicalBytes(events)),
    takenBack: sha256Hex(canonicalBytes(takenBack)),
    eventCount: events.length,
  };
}

export const replayBundleId = (manifest: ReplayBundleManifest): string =>
  sha256Hex(canonicalBytes(manifest));

export function encodeReplayBundle(bundle: ReplayBundle): Uint8Array {
  return canonicalBytes({ kind: BUNDLE_KIND, version: REPLAY_BUNDLE_VERSION, ...bundle });
}

/**
 * Exports one partition at its committed head: the committed row fixes the head, the final hash and
 * the pack, then the birth and the event rows 1 through the head are read under `authorization`. It
 * writes nothing, so an interrupted export is rerun. v1 exports public events only.
 */
export async function exportReplayBundle(
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  ports: ReplayBundleExportPorts,
): Promise<{ bytes: Uint8Array; bundleId: string; manifest: ReplayBundleManifest }> {
  const committed = await ports.snapshots.readCommitted(authorization, scope);
  if (committed === undefined) throw new RangeError("the partition has no committed state");
  const head = committed.coveredPartitionSequence;
  const stored = await ports.birth.readBirth({
    authorization,
    worldId: scope.worldId,
    timelineId: scope.timelineId,
  });
  const text = new TextDecoder("utf-8", { fatal: true });
  const events: string[] = [];
  let takenBack: readonly TakenBackStretch[] = [];
  for (let from = 1n; from <= head; from += EXPORT_PAGE) {
    const to = from + EXPORT_PAGE - 1n < head ? from + EXPORT_PAGE - 1n : head;
    const rows = await ports.events.readPartitionRows(scope, { from, to });
    for (const bytes of rows.eventBytes) events.push(text.decode(bytes));
    takenBack = rows.takenBack ?? [];
    // What this export holds of the journal would be of two lines.
    if (nextInPlay(head, takenBack) !== head)
      throw new RangeError("an undo took the partition back while it was exported");
  }
  takenBack = takenBack.filter(({ through }) => through < head);
  const included = privacyClasses(events);
  if (included.some((privacyClass) => privacyClass !== "public_scene"))
    throw new RangeError("replay bundle v1 exports public_scene events only");
  const birth: ReplayBundleBirth = {
    birth: stored.birth,
    seedResources: stored.seedResources.map((resource) => ({
      ...resource,
      bytes: hexOf(resource.bytes),
    })),
    ...(stored.placesPolicy && {
      placesPolicy: { path: stored.placesPolicy.path, bytes: hexOf(stored.placesPolicy.bytes) },
    }),
  };
  const manifest: ReplayBundleManifest = {
    scope: { ...committed.scope, streamId: committed.streamId },
    head: { partitionSequence: head },
    compatibility: snapshotCompatibility(committed.packContentHash),
    privacy: { included, omitted: [] },
    expected: { finalStateHash: committed.stored.stateHash },
    sections: replayBundleSections({ birth, events, takenBack }),
  };
  const bytes = encodeReplayBundle({ manifest, birth, events, takenBack });
  return { bytes, bundleId: replayBundleId(manifest), manifest };
}

/** The distinct privacy classes of event texts, sorted. */
function privacyClasses(events: readonly string[]): PrivacyClass[] {
  const classes = new Set(
    events.map((text) => {
      const event = JSON.parse(text) as {
        type: string;
        privacyClass: PrivacyClass;
        payload?: { kind?: string };
      };
      // The scene journal also carries recipient-only words. V1 cannot omit a sequence.
      if (event.type === VISITOR_SPEECH && event.payload?.kind === "whisper")
        throw new ReplayBundleIntegrityError("privacy");
      return event.privacyClass;
    }),
  );
  return [...classes].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function typeOf(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value === "object" ? "record" : typeof value;
}

/** The fields the verifier reads, by path; the replay ports check the rest. */
const SHAPE = [
  ["kind", "string"],
  ["version", "number"],
  ["events", "array"],
  ["takenBack", "array"],
  ["birth.birth", "record"],
  ["birth.seedResources", "array"],
  ["manifest.scope", "record"],
  ["manifest.head.partitionSequence", "bigint"],
  ["manifest.compatibility", "record"],
  ["manifest.privacy.included", "array"],
  ["manifest.privacy.omitted", "array"],
  ["manifest.expected.finalStateHash", "string"],
  ["manifest.sections.birth", "string"],
  ["manifest.sections.events", "string"],
  ["manifest.sections.takenBack", "string"],
  ["manifest.sections.eventCount", "number"],
] as const;

const at = (value: unknown, path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>(
      (node, key) =>
        typeOf(node) === "record" ? (node as Record<string, unknown>)[key] : undefined,
      value,
    );

/** Decodes format v1 in canonical form, or throws `ReplayBundleIntegrityError("malformed")`. */
export function decodeReplayBundle(bytes: Uint8Array): ReplayBundle {
  let value: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const wrapper: unknown = JSON.parse(text);
    if (
      Array.isArray(wrapper) &&
      wrapper.length === 2 &&
      wrapper[0] === CANONICAL_ENCODING_VERSION
    ) {
      const decoded = plainValue(decodeCanonicalNode(wrapper[1]));
      if (canonicalSerialize(decoded) === text) value = decoded;
    }
  } catch (error) {
    if (
      !(
        error instanceof TypeError ||
        error instanceof SyntaxError ||
        error instanceof CanonicalNodeError
      )
    )
      throw error;
  }
  if (
    !SHAPE.every(([path, type]) => typeOf(at(value, path)) === type) ||
    at(value, "kind") !== BUNDLE_KIND ||
    at(value, "version") !== REPLAY_BUNDLE_VERSION ||
    !(at(value, "events") as unknown[]).every((event) => typeof event === "string") ||
    !(at(value, "takenBack") as unknown[]).every(
      (stretch) =>
        typeOf(at(stretch, "after")) === "bigint" && typeOf(at(stretch, "through")) === "bigint",
    )
  ) {
    throw new ReplayBundleIntegrityError("malformed");
  }
  const { kind: _kind, version: _version, ...bundle } = value as Record<string, unknown>;
  return bundle as unknown as ReplayBundle;
}

/** Never reaches a database: the offline ports ignore authorization. */
const OFFLINE: RuntimeAuthorizationContext = {
  tenantId: "" as RuntimeAuthorizationContext["tenantId"],
  principalId: "offline-bundle-verifier" as PrincipalId,
  privacyCeiling: { version: 1, allowedCategories: [] },
};

/**
 * Verifies a bundle with no database and no credentials: the section hashes first, then the
 * compatibility set, then replay of the birth and every event through the unchanged replay path over
 * in-memory ports, whose final hash must equal the manifest's. A bundle is hashed, not signed: compare
 * the returned `finalStateHash` with an independent reference to anchor authenticity. Manifest signing
 * belongs to Wave 9 RW-0902's private export (Wave 9 plan §6.2, issue 837).
 */
export async function verifyReplayBundle(
  bytes: Uint8Array,
  options: { readonly decodeResource: DecodeResource },
): Promise<ReplayBundleVerification> {
  const bundle = decodeReplayBundle(bytes);
  const { manifest, birth, events, takenBack } = bundle;
  const sections = replayBundleSections(bundle);
  if (canonicalSerialize(sections) !== canonicalSerialize(manifest.sections))
    throw new ReplayBundleIntegrityError("section-hash");
  const current = snapshotCompatibility(manifest.compatibility.packContentHash);
  const field = (Object.keys(current) as (keyof SnapshotCompatibility)[]).find(
    (key) => manifest.compatibility[key] !== current[key],
  );
  if (field !== undefined) throw new ReplayBundleIncompatibleError(field);

  if (
    canonicalSerialize(privacyClasses(events)) !== canonicalSerialize(manifest.privacy.included) ||
    manifest.privacy.omitted.length > 0
  )
    throw new ReplayBundleIntegrityError("privacy");
  const head = manifest.head.partitionSequence;
  const encoder = new TextEncoder();
  /** How many events in play stand before a sequence. */
  const placeOf = (sequence: bigint) =>
    Number(
      takenBack.reduce((place, { after, through }) => {
        const end = through < sequence ? through : sequence - 1n;
        return end > after ? place - (end - after) : place;
      }, sequence - 1n),
    );
  const rows = async (_scope: unknown, range: SequenceRange) => {
    const to = range.to === undefined || range.to > head ? head : range.to;
    const from = range.from ?? 1n;
    const slice = from > to ? [] : events.slice(placeOf(from), placeOf(to + 1n));
    return { head, eventBytes: slice.map((event) => encoder.encode(event)), takenBack };
  };
  const ports = {
    events: new JournalRangeReader(
      { readPartitionRows: rows, readStreamRows: rows } as JournalRangeSource,
      JOURNAL_EVENT_REGISTRY,
    ),
    birth: {
      readBirth: async () => ({
        birth: birth.birth,
        seedResources: birth.seedResources.map((resource) => ({
          ...resource,
          bytes: bytesOf(resource.bytes),
        })),
        ...(birth.placesPolicy && {
          placesPolicy: { ...birth.placesPolicy, bytes: bytesOf(birth.placesPolicy.bytes) },
        }),
      }),
    },
    decodeResource: options.decodeResource,
  };
  const scope = manifest.scope;
  const start = await replayBirth(OFFLINE, scope, ports);
  const replayed = await replayPartition(scope, start, head, ports);
  if (!replayReached(replayed, manifest.expected.finalStateHash))
    throw new ReplayBundleIntegrityError("final-state");
  return {
    bundleId: replayBundleId(manifest),
    finalStateHash: manifest.expected.finalStateHash,
    eventsApplied: replayed.eventsApplied,
    coveredPartitionSequence: replayed.coveredPartitionSequence,
    privacy: manifest.privacy,
  };
}
