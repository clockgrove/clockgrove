// test-tier: 0
// test-seconds: 0.5
// test-claim: The world's bringing rules decide what a member may send to the media desk and what
//   stays: the file under full, only the words under words, and no ticket and nothing kept for a
//   kind they don't allow

// Issue 1926: the world's bringing rules, as the deployment's cap lowers them, decide what a member
// may send to the media desk and what stays: the ticket says `file` under `full` and `words` under
// `words`, where the desk keeps no file and the world keeps the words; rules lowered after the
// ticket have the desk erase the file first, and with no rule for the kind nothing stays. The
// world's routes run as in production; the item store is an in-memory stand-in and the desk a
// stand-in `fetch`.
import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { type BringingPolicy, capBringing } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { decodeJwt, exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { expect, it } from "vitest";
import {
  answerMedia,
  decodeMediaRequest,
  type MediaDeskPort,
  type MediaItem,
  type MediaItems,
  type MediaRoute,
  type MediaTickets,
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
  const state = { policy, deskUp: true, erased: [] as string[] };
  // The player said yes to the notice for the rules as they stood when the world started.
  const agreed = (await mediaNotice(policy && capBringing(policy, undefined))).version;
  const tickets = {
    agreed: async () => agreed,
    issue: async () => undefined,
  } as unknown as MediaTickets;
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
    tickets: (operation) => operation(tickets),
    fetch: async (_input, init) => {
      if (!state.deskUp) return new Response("{}", { status: 503 });
      const headers = new Headers(init?.headers);
      const token = headers.get("authorization")?.slice("Bearer ".length) ?? "";
      state.erased.push(String(decodeJwt(token).item));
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
    );
  /** What the sender may open of an item as their own. */
  const own = (item: string) =>
    ownMedia(
      port,
      { principalId: SENDER } as unknown as RuntimeAuthorizationContext,
      SCOPE as unknown as Parameters<typeof ownMedia>[2],
      item,
    );
  const receipt = async (item: string, keep: "file" | "words" = "file") =>
    new SignJWT({ item, kind: "photo", keep, words: "A lamp on a wet sill." })
      .setProtectedHeader({ alg: "EdDSA", typ: "media-receipt+jwt" })
      .setIssuer("clockgrove-media-desk")
      .setAudience(await worldIssuer("https://world.test", SCOPE))
      .setSubject(SENDER)
      .setIssuedAt()
      .setExpirationTime("7d")
      .sign(deskKey.privateKey);
  return { state, rows, ask, own, receipt };
}

it("gives no ticket for a kind the world's bringing rules don't name, or when they are off", async () => {
  for (const policy of [
    undefined,
    {
      level: "full",
      search: "room",
      recording: { becomes: "a tape", needsPlayer: true, perVisitor: 1, worldTotal: 2 },
    },
    { level: "off", search: "room" },
  ] as (BringingPolicy | undefined)[]) {
    const { ask } = await world(
      policy &&
        ({
          ...policy,
          filters: { violence: false, hate: false, badLanguage: null },
        } as BringingPolicy),
    );
    expect(await ask("ticket", { kind: "photo" })).toEqual({
      status: 403,
      body: { error: "media_not_allowed", reason: "This world doesn't take this kind of file." },
    });
  }
});

const rules = (level: "full" | "words"): BringingPolicy =>
  ({
    level,
    search: "room",
    photograph,
    filters: { violence: false, hate: false, badLanguage: null },
  }) as BringingPolicy;

it("under words, the ticket says so and the world keeps the desk's words with no erase call and no file", async () => {
  const { state, rows, ask, own, receipt } = await world(rules("words"));
  const ticket = await ask("ticket", { kind: "photo" });
  expect(decodeJwt(String(ticket.body.ticket))).toMatchObject({ kind: "photo", keep: "words" });
  const item = crypto.randomUUID();
  // The desk is down: a `words` receipt needs nothing of it, as it kept no file.
  state.deskUp = false;
  expect(await ask("receipt", { receipt: await receipt(item, "words") })).toEqual({
    status: 200,
    body: { item, kind: "photo", words: "A lamp on a wet sill.", kept: "words" },
  });
  expect(state.erased).toEqual([]);
  expect(rows.get(item)?.state).toBe("words");
  expect(await own(item)).toBeUndefined();
  state.deskUp = true;
  expect(await ask("erase", { item })).toEqual({ status: 200, body: { erased: true } });
  expect(rows.get(item)).toMatchObject({ state: "erased", words: "" });
});

it("rules lowered to words after a file ticket: the desk erases the file before the world records anything, so a desk that is down leaves nothing to open", async () => {
  const { state, rows, ask, own, receipt } = await world(rules("full"));
  const ticket = await ask("ticket", { kind: "photo" });
  expect(decodeJwt(String(ticket.body.ticket))).toMatchObject({ keep: "file" });
  state.policy = rules("words");
  const item = crypto.randomUUID();
  const token = await receipt(item);
  state.deskUp = false;
  expect(await ask("receipt", { receipt: token })).toEqual({
    status: 502,
    body: { error: "media_desk_unreachable" },
  });
  // Nothing recorded, so nothing can be opened while the desk still holds the file.
  expect(rows.get(item)).toBeUndefined();
  expect(await own(item)).toBeUndefined();
  state.deskUp = true;
  expect(await own(item)).toBeUndefined();
  expect(await ask("receipt", { receipt: token })).toEqual({
    status: 200,
    body: { item, kind: "photo", words: "A lamp on a wet sill.", kept: "words" },
  });
  expect(state.erased).toEqual([item]);
  expect(rows.get(item)?.state).toBe("words");
  expect(await own(item)).toBeUndefined();
});

it("rules removed after an item was kept as words: a resubmitted receipt forgets the words", async () => {
  const { state, rows, ask, receipt } = await world(rules("words"));
  const item = crypto.randomUUID();
  const token = await receipt(item, "words");
  expect((await ask("receipt", { receipt: token })).status).toBe(200);
  state.policy = undefined;
  expect(await ask("receipt", { receipt: token })).toEqual({
    status: 403,
    body: { error: "media_not_allowed" },
  });
  expect(rows.get(item)).toMatchObject({ state: "erased", words: "" });
  // The desk kept no file, but the answer it keeps to a page upload may still hold the words.
  expect(state.erased).toEqual([item]);
});

it("keeps the file under full, and nothing once the rules no longer allow the kind", async () => {
  const { state, rows, ask, own, receipt } = await world(rules("full"));
  const kept = crypto.randomUUID();
  expect((await ask("receipt", { receipt: await receipt(kept) })).body).toMatchObject({
    kept: "file",
  });
  expect(state.erased).toEqual([]);
  expect(await own(kept)).toMatchObject({ mediaId: kept });

  state.policy = undefined;
  const late = crypto.randomUUID();
  expect(await ask("receipt", { receipt: await receipt(late) })).toEqual({
    status: 403,
    body: { error: "media_not_allowed" },
  });
  expect(state.erased).toEqual([late]);
  expect(rows.get(late)?.state).toBe("erased");
  // An item kept before the change stays the sender's to open or erase.
  expect(await own(kept)).toMatchObject({ mediaId: kept });
});
