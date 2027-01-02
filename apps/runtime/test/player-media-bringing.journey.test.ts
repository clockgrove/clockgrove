// test-tier: 0
// test-seconds: 0.5
// test-claim: Under the active bringing rules, a disallowed kind never gets as far as checking.
import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { type BringingPolicy, capBringing } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { expect, it } from "vitest";
import {
  answerMedia,
  answerUpload,
  decodeMediaRequest,
  type MediaItem,
  type MediaItems,
  type MediaRoute,
  type MediaUploadRow,
  type MediaUploads,
  mediaNotice,
  type PlayerMediaPort,
} from "../src/player-media.js";

const SCOPE = {
  tenantId: "tenant-a",
  worldId: "world-a",
  timelineId: "timeline-a",
  spaceId: "hall",
};
const SENDER = "principal-a";

async function world(policy: BringingPolicy | undefined) {
  const rows = new Map<string, MediaItem>();
  const store: MediaItems = {
    async keep(_authorization, _scope, receipt, state) {
      if (!rows.has(receipt.item)) rows.set(receipt.item, { ...receipt, state });
      return rows.get(receipt.item)!.state;
    },
    async find(_authorization, _scope, item) {
      return rows.get(item);
    },
    async settle(_authorization, _scope, item, state) {
      if (state === "words" && rows.get(item.item)?.state !== "kept") return;
      rows.set(item.item, { ...item, words: state === "words" ? item.words : "", state });
    },
  };
  const state = { policy, intakes: 0 };
  // The player said yes to the notice for the rules as they stood when the world started.
  const agreed = (await mediaNotice(policy && capBringing(policy, undefined))).version;
  const sent = new Map<string, MediaUploadRow>();
  const uploads = {
    agreed: async () => agreed,
    issue: async (_authorization, _scope, { id, kind }) => {
      sent.set(id, { uploadId: id, kind, state: "checking", expired: false });
      return undefined;
    },
    find: async (_authorization, _scope, id) => sent.get(id),
    answer: async (_authorization, _scope, id, answer) => {
      const next = answerUpload(sent.get(id)!, answer);
      if (typeof next === "string") return next;
      sent.set(id, { ...next, expired: false });
      return sent.get(id);
    },
  } as Partial<MediaUploads> as MediaUploads;
  const port: PlayerMediaPort = {
    get intake(): never {
      state.intakes++;
      throw new Error("unexpected check");
    },
    mode: async () => "invited",
    bringing: async () => state.policy && capBringing(state.policy, undefined),
    items: (operation) => operation(store),
    uploads: (operation) => operation(uploads),
  };
  const ask = (route: MediaRoute, body: object) =>
    answerMedia(
      port,
      route,
      decodeMediaRequest(route, { version: 1, ...SCOPE, ...body }),
      { principalId: SENDER, roles: [] as readonly string[] } as TrustedExecutionContext,
      { principalId: SENDER } as unknown as RuntimeAuthorizationContext,
      { body: new Blob(["a photo"]).stream(), length: null },
    );
  return { ask, state };
}
it("takes no file of a kind the world's bringing rules don't name, or when they are off", async () => {
  for (const policy of [
    undefined,
    {
      level: "full",
      search: "room",
      recording: { becomes: "a tape", needsPlayer: true, perVisitor: 1, worldTotal: 2 },
    },
    { level: "off", search: "room" },
  ] as (BringingPolicy | undefined)[]) {
    const { ask, state } = await world(
      policy &&
        ({
          ...policy,
          filters: { violence: false, hate: false, badLanguage: null },
        } as BringingPolicy),
    );
    expect(await ask("send", { kind: "photo" })).toEqual({
      status: 403,
      body: { error: "media_not_allowed", reason: "This world doesn't take this kind of file." },
    });
    expect(state.intakes).toBe(0);
  }
});
