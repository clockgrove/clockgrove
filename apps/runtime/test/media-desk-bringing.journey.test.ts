// test-tier: 0
// test-seconds: 0.5
// test-claim: The world's bringing rules decide what a member may send to the media desk and what
//   stays: the file under full, only the words under words, and nothing taken or kept of a
//   kind they don't allow

// Issue 1926: the world's bringing rules, as the deployment's cap lowers them, decide what a member
// may send to the media desk and what stays: the world's request says `file` under `full` and `words`
// under `words`, where the desk keeps no file and the world keeps the words; rules lowered while the
// file is checked have the desk erase it first, and with no rule for the kind nothing stays. The
// world's routes run as in production; the item store is an in-memory stand-in and the desk a
// stand-in `fetch`.
import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { type BringingPolicy, capBringing } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { decodeJwt, exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { expect, it } from "vitest";
import {
  answerMedia,
  answerUpload,
  decodeMediaRequest,
  type MediaDeskPort,
  type MediaItem,
  type MediaItems,
  type MediaRoute,
  type MediaUploadRow,
  type MediaUploads,
  mediaDeskSigner,
  mediaNotice,
  ownMedia,
  worldIssuer,
} from "../src/media-desk.js";

const SCOPE = {
  tenantId: "tenant-a",
  worldId: "world-a",
  timelineId: "timeline-a",
  spaceId: "hall",
};
const SENDER = "principal-a";
const photograph = { becomes: "a print", needsLight: true, perVisitor: 3, worldTotal: 40 };

async function world(policy: BringingPolicy | undefined) {
  const pair = async () => {
    const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
    const strip = ({ kty, crv, x, d }: JWK) => ({ kty, crv, x, ...(d ? { d } : {}) }) as JWK;
    return {
      privateKey,
      publicJwk: strip(await exportJWK(publicKey)),
      privateJwk: strip(await exportJWK(privateKey)),
    };
  };
  const [worldKey, deskKey] = [await pair(), await pair()];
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
  const state: {
    policy: BringingPolicy | undefined;
    /** The rules once the file is with the desk, when they change then. */
    later?: BringingPolicy | undefined;
    deskUp: boolean;
    receipt: string;
    intakes: number;
    erased: string[];
  } = { receipt: "", policy, deskUp: true, erased: [] as string[], intakes: 0 };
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
  const port: MediaDeskPort = {
    url: "https://desk.test",
    signer: mediaDeskSigner(
      {
        url: "https://desk.test",
        deskKey: deskKey.publicJwk,
        worldKey: worldKey.privateJwk,
      },
      "https://world.test",
    ),
    mode: async () => "invited",
    bringing: async () => state.policy && capBringing(state.policy, undefined),
    items: (operation) => operation(store),
    uploads: (operation) => operation(uploads),
    // The desk passes the file, keeping what the request says, and erases when it is up.
    fetch: async (input, init) => {
      const token = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
      const claims = decodeJwt(token);
      if (String(input).endsWith("/intake")) {
        state.intakes += 1;
        await new Response(init?.body).arrayBuffer();
        state.policy = "later" in state ? state.later : state.policy;
        const item = String(claims.jti);
        const { keep } = claims as { keep: "file" | "words" };
        state.receipt = await receipt(item, keep);
        return Response.json({ status: "passed", item, receipt: state.receipt });
      }
      if (!state.deskUp) return new Response("{}", { status: 503 });
      if (String(input).endsWith("/intake/answer"))
        return Response.json({ status: "passed", item: claims.upload, receipt: state.receipt });
      state.erased.push(String(claims.item));
      return Response.json({ erased: true });
    },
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
  /** What the sender may open of an item as their own. */
  const own = (item: string) =>
    ownMedia(
      port,
      { principalId: SENDER } as unknown as RuntimeAuthorizationContext,
      SCOPE as unknown as Parameters<typeof ownMedia>[2],
      item,
    );
  const receipt = async (item: string, keep: "file" | "words") =>
    new SignJWT({ item, kind: "photo", keep, words: "A lamp on a wet sill." })
      .setProtectedHeader({ alg: "EdDSA", typ: "media-receipt+jwt" })
      .setIssuer("clockgrove-media-desk")
      .setAudience(await worldIssuer("https://world.test", SCOPE))
      .setSubject(SENDER)
      .setIssuedAt()
      .setExpirationTime("7d")
      .sign(deskKey.privateKey);
  return { state, rows, ask, own };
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

const rules = (level: "full" | "words"): BringingPolicy =>
  ({
    level,
    search: "room",
    photograph,
    filters: { violence: false, hate: false, badLanguage: null },
  }) as BringingPolicy;

/** What a passed photo's upload answers, with what of it was kept. */
const passed = (kept: "file" | "words") => ({
  status: 200,
  body: {
    upload: {
      uploadId: expect.any(String),
      kind: "photo",
      state: "passed",
      item: expect.any(String),
    },
    words: "A lamp on a wet sill.",
    kept,
  },
});
const itemOf = (answer: { body: Record<string, unknown> }) =>
  (answer.body.upload as { item: string }).item;

it("under words, the world keeps the desk's words with no erase call and no file", async () => {
  const { state, rows, ask, own } = await world(rules("words"));
  // The desk erases nothing now: a `words` receipt needs nothing of it, as it kept no file.
  state.deskUp = false;
  const answer = await ask("send", { kind: "photo" });
  expect(answer).toEqual(passed("words"));
  const item = itemOf(answer);
  expect(state.erased).toEqual([]);
  expect(rows.get(item)?.state).toBe("words");
  expect(await own(item)).toBeUndefined();
  state.deskUp = true;
  expect(await ask("erase", { item })).toEqual({ status: 200, body: { erased: true } });
  expect(rows.get(item)).toMatchObject({ state: "erased", words: "" });
});

it("rules lowered to words while a file is checked: the desk erases the file before the world records anything, so a desk that is down leaves nothing to open", async () => {
  const { state, rows, ask, own } = await world(rules("full"));
  state.later = rules("words");
  state.deskUp = false;
  expect(await ask("send", { kind: "photo" })).toEqual({
    status: 502,
    body: { error: "media_desk_unreachable" },
  });
  // Nothing recorded, so nothing can be opened while the desk still holds the file.
  const item = String(decodeJwt(state.receipt).item);
  expect(rows.get(item)).toBeUndefined();
  expect(await own(item)).toBeUndefined();
  state.deskUp = true;
  // The upload's id is the item's here, as this desk names it.
  expect(await ask("collect", { uploadId: item })).toEqual(passed("words"));
  expect(state.erased).toEqual([item]);
  expect(rows.get(item)?.state).toBe("words");
  expect(await own(item)).toBeUndefined();
});

it("keeps the file under full, and nothing once the rules no longer allow the kind", async () => {
  const { state, rows, ask, own } = await world(rules("full"));
  const answer = await ask("send", { kind: "photo" });
  expect(answer).toEqual(passed("file"));
  const kept = itemOf(answer);
  expect(state.erased).toEqual([]);
  expect(await own(kept)).toMatchObject({ mediaId: kept });

  state.later = undefined;
  expect((await ask("send", { kind: "photo" })).body.upload).toMatchObject({
    state: "refused",
    outcome: "not-allowed",
    reason: "This world no longer takes this kind of file, so it was deleted and nothing was kept.",
  });
  const late = String(decodeJwt(state.receipt).item);
  expect(state.erased).toEqual([late]);
  expect(rows.get(late)?.state).toBe("erased");
  // An item kept before the change stays the sender's to open or erase.
  expect(await own(kept)).toMatchObject({ mediaId: kept });
});
