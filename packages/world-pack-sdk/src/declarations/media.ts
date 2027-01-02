import { MEDIA_KINDS, type MediaKind } from "@clockgrove/contracts";
import type { PolicyReading, VisitorDeclaration } from "../declaration.js";
import { fail, forEachEntry, readEach, readTogether } from "../errors.js";
import { list } from "../validation/policy-fields.js";
import { compareText, identity, isRecord, isResourcePath, text } from "../validation/shape.js";
import type { VisitorEntity } from "../visitor-policy.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    media: {
      policy: "allowedMedia" | "guestMedia";
      entity: "media";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    /** Media kinds the world allows visitors; absent allows none. */
    readonly allowedMedia?: readonly MediaKind[];
    /** The kinds of `allowedMedia` granted to shared-space guests, whose token carries no grant. */
    readonly guestMedia?: readonly MediaKind[];
  }
  interface VisitorEntity {
    readonly media?: FoundMedia;
  }
}

export interface FoundMedia {
  readonly kind: "recording" | "photograph" | "film";
  readonly transcript?: string;
  readonly description?: string;
  readonly assetId?: string;
  /** The file the pack carries for `assetId`, a path inside its `media/` directory. */
  readonly file?: string;
  readonly playerId?: string;
  readonly needsLight?: true;
  /** In a published copy of a pack: the file's name, `assetId` and words are left out. */
  readonly withheld?: true;
}

/** What a thing of a published copy says in place of the words left out. */
export const WITHHELD_WORDS = "You can open this in the world.";

// 4000 leaves room for a caption under 96 units within the 4096-unit perception description.
const MEDIA_TEXT_LIMIT = 4000;

function foundMedia(media: unknown, path: string, thing: string): FoundMedia {
  if (!isRecord(media)) return fail("INVALID_POLICY", path, "expected a record");
  const { kind } = media;
  if (kind !== "recording" && kind !== "photograph" && kind !== "film")
    return fail("INVALID_POLICY", `${path}.kind`, "expected recording, photograph or film");
  return readTogether<FoundMedia>((attempt, report) => {
    const words = kind === "recording" ? "transcript" : "description";
    const withheld = Object.hasOwn(media, "withheld");
    if (withheld && media.withheld !== true)
      report("INVALID_POLICY", `${path}.withheld`, "expected true; omit withheld otherwise");
    const own = withheld ? ["withheld"] : [words, "assetId", "file"];
    const keys = ["kind", ...own, "playerId", "needsLight"];
    for (const key of Object.keys(media).sort(compareText))
      if (!keys.includes(key))
        report("INVALID_POLICY", `${path}.${key}`, `not allowed on a ${kind}`);
    const written = withheld
      ? WITHHELD_WORDS
      : attempt(() => text(media[words], `${path}.${words}`, "INVALID_POLICY"));
    if (written !== undefined && written.length > MEDIA_TEXT_LIMIT)
      report(
        "INVALID_POLICY",
        `${path}.${words}`,
        `expected at most ${MEDIA_TEXT_LIMIT} characters`,
      );
    if (Object.hasOwn(media, "file") && !isResourcePath(media.file))
      report(
        "INVALID_RESOURCE_PATH",
        `${path}.file`,
        `"${thing}" names ${JSON.stringify(media.file)}, which is no normalized path inside media/`,
      );
    if (Object.hasOwn(media, "file") && !Object.hasOwn(media, "assetId"))
      report(
        "INVALID_POLICY",
        `${path}.assetId`,
        `"${thing}" names media/${media.file} without the asset id it opens by`,
      );
    if (Object.hasOwn(media, "needsLight") && media.needsLight !== true)
      report("INVALID_POLICY", `${path}.needsLight`, "expected true; omit needsLight otherwise");
    const assetId =
      Object.hasOwn(media, "assetId") && attempt(() => identity(media.assetId, `${path}.assetId`));
    const playerId =
      Object.hasOwn(media, "playerId") &&
      attempt(() => text(media.playerId, `${path}.playerId`, "INVALID_POLICY"));
    return {
      kind,
      [words]: written,
      ...(assetId && { assetId }),
      ...(Object.hasOwn(media, "file") && { file: media.file as string }),
      ...(playerId && { playerId }),
      ...(media.needsLight === true && { needsLight: true as const }),
      ...(withheld && { withheld: true as const }),
    };
  });
}

function mediaKinds(value: unknown, path: string): readonly MediaKind[] {
  const kinds = readEach(list(value, path), (item, i) => {
    if (!MEDIA_KINDS.includes(item as MediaKind))
      fail("INVALID_POLICY", `${path}[${i}]`, `expected one of ${MEDIA_KINDS.join(", ")}`);
    return item as MediaKind;
  });
  if (new Set(kinds).size !== kinds.length) fail("INVALID_POLICY", path, "duplicate media kind");
  return kinds;
}

function checkMedia({ policy: { entities }, path, entityIds, report }: PolicyReading): void {
  // One asset id is one file: whatever opens by it must be the same for every thing that has it.
  const carried = new Map<string, VisitorEntity>();
  forEachEntry(entities, (entity, i) => {
    const { assetId, file, kind } = entity.media ?? {};
    if (assetId === undefined) return;
    const other = carried.get(assetId) ?? entity;
    carried.set(assetId, other);
    const its = other.media!;
    if (its.file !== file || (file !== undefined && its.kind !== kind))
      report(
        "INVALID_POLICY",
        `${path}.entities[${i}].media.file`,
        `"${entity.id}" and "${other.id}" share an asset id but not the same file and kind: ${file ?? "no file"}, ${its.file ?? "no file"}`,
      );
  });
  forEachEntry(entities, (entity, i) => {
    const playerId = entity.media?.playerId;
    if (playerId !== undefined && (playerId === entity.id || !entityIds.has(playerId)))
      report("INVALID_POLICY", `${path}.entities[${i}].media.playerId`, "expected another entity");
  });
}

export const mediaDeclaration: VisitorDeclaration<"media"> = {
  id: "media",
  policy: {
    allowedMedia: { order: 80, read: mediaKinds },
    guestMedia: { order: 90, read: mediaKinds },
  },
  entity: { media: { order: 80, read: (value, at, { id }) => foundMedia(value, at, id) } },
  agrees: { order: 10, check: checkMedia },
};
