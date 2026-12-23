// Issue 1926: the world's bringing rules, as the deployment's cap lowers them, decide what a member
// may send to the media desk and what stays: `full` keeps the file, `words` has the desk erase it
// and keeps the words, and with no rule for the kind there is no ticket and nothing stays. The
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
  mediaDeskSigner,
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
    async keep(_authorization, _scope, receipt) {
      if (!rows.has(receipt.item)) rows.set(receipt.item, { ...receipt, state: "kept" });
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
      { principalId: SENDER } as TrustedExecutionContext,
      { principalId: SENDER } as unknown as RuntimeAuthorizationContext,
    );
  const receipt = async (item: string) =>
    new SignJWT({ item, kind: "photo", words: "A lamp on a wet sill." })
      .setProtectedHeader({ alg: "EdDSA", typ: "media-receipt+jwt" })
      .setIssuer("clockgrove-media-desk")
      .setAudience(await worldIssuer("https://world.test", SCOPE))
      .setSubject(SENDER)
      .setIssuedAt()
      .setExpirationTime("7d")
      .sign(deskKey.privateKey);
  return { state, rows, ask, receipt };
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
      body: { error: "media_not_allowed" },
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

it("under words, has the desk erase the file and keeps only the words, retrying a desk that was down", async () => {
  const { state, rows, ask, receipt } = await world(rules("words"));
  expect((await ask("ticket", { kind: "photo" })).status).toBe(200);
  const item = crypto.randomUUID();
  const token = await receipt(item);
  state.deskUp = false;
  expect(await ask("receipt", { receipt: token })).toEqual({
    status: 502,
    body: { error: "media_desk_unreachable" },
  });
  // Still kept, so a retry, or the sender's own erase, reaches it.
  expect(rows.get(item)?.state).toBe("kept");
  state.deskUp = true;
  expect(await ask("receipt", { receipt: token })).toEqual({
    status: 200,
    body: { item, kind: "photo", words: "A lamp on a wet sill.", kept: "words" },
  });
  expect(state.erased).toEqual([item]);
  expect(rows.get(item)?.state).toBe("words");
  // There is no file to link; erasing forgets the words.
  expect((await ask("link", { item })).status).toBe(404);
  expect(await ask("erase", { item })).toEqual({ status: 200, body: { erased: true } });
  expect(rows.get(item)).toMatchObject({ state: "erased", words: "" });
});

it("keeps the file under full, and nothing once the rules no longer allow the kind", async () => {
  const { state, rows, ask, receipt } = await world(rules("full"));
  const kept = crypto.randomUUID();
  expect((await ask("receipt", { receipt: await receipt(kept) })).body).toMatchObject({
    kept: "file",
  });
  expect(state.erased).toEqual([]);
  expect((await ask("link", { item: kept })).status).toBe(200);

  state.policy = undefined;
  const late = crypto.randomUUID();
  expect(await ask("receipt", { receipt: await receipt(late) })).toEqual({
    status: 403,
    body: { error: "media_not_allowed" },
  });
  expect(state.erased).toEqual([late]);
  expect(rows.get(late)?.state).toBe("erased");
  // An item kept before the change stays the sender's to link or erase.
  expect((await ask("link", { item: kept })).status).toBe(200);
});
