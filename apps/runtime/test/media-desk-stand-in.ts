import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { exportJWK, generateKeyPair, type JWK, jwtVerify, SignJWT } from "jose";
import { decodePrivateGameAnswer } from "../../../packages/client/src/index.js";
import { createTicketBook } from "../../media-desk/src/tickets.js";

const pair = async () => {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
  const { kty, crv, x, d } = (await exportJWK(privateKey)) as JWK;
  return { publicKey, privateKey, publicJwk: { kty, crv, x }, privateJwk: { kty, crv, x, d } };
};

/** The desk's fixed sentence (apps/media-desk/docs/media-desk.md, Refusals), as a literal. */
export const PERSONAL_TEXT =
  "This photo shows readable personal details, so it was deleted and nothing was kept.";

/**
 * A loopback media desk as a world sees it (docs/protocols/media-desk.md): it takes one file on a
 * request the world signed, once, refuses one that says `personal` and passes any other with
 * `words`, keeps its answer for that world and sender, erases a file only for the sender whose file
 * it is, and sends a file it still has on its world's signed request, taken once (`asked` keeps what
 * each held). `intakes` holds every file that began to reach it, whoever sent it. It draws the place
 * of an answer the client SDK reads, for a pass that names pictures (`drawn`). The desk's own
 * checks are proved in apps/media-desk/test.
 */
export async function standInDesk(words: () => string) {
  const [world, desk] = await Promise.all([pair(), pair()]);
  const files = new Map<string, { owner: string; bytes: Buffer }>();
  /** The kept answers by item; the real desk drops each after a day. */
  const answers = new Map<string, Record<string, unknown>>();
  const intakes: { claims: Record<string, unknown>; bytes: Buffer }[] = [];
  const itemOf = (owner: unknown, upload: unknown) =>
    createHash("sha256")
      .update(`${owner} ${upload}`)
      .digest("hex")
      .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/u, "$1-$2-$3-$4-$5");
  const erased: string[] = [];
  const asked: Record<string, unknown>[] = [];
  const drawn: { owner: string; answer: ReturnType<typeof decodePrivateGameAnswer> }[] = [];
  const state = {
    transcript: [] as { name?: string; words?: string; start: number; end: number }[],
    plays: [] as { body: unknown; status: number }[],
    stallRadio: false,
    art: undefined as string | undefined,
    radio: undefined as string | undefined,
    down: false,
    /** What happens elsewhere while the desk is asked to erase. */
    meanwhile: async () => {},
    /** Drops the connection once the whole file is there, so the world has no answer yet. */
    silent: false,
    /** What the desk refuses every file with. */
    refuses: undefined as { category: string; reason: string } | undefined,
    /** Another receipt than the desk's own, for the item it gave. */
    receipt: undefined as ((item: string) => Promise<string>) | undefined,
  };
  /** A receipt as the desk signs it, or with other claims or another key. */
  const receipt = (claims: Record<string, unknown>, key: CryptoKey = desk.privateKey) =>
    new SignJWT({ iss: "clockgrove-media-desk", ...claims })
      .setProtectedHeader({ alg: "EdDSA", typ: "media-receipt+jwt" })
      .setIssuedAt()
      .setExpirationTime("7d")
      .sign(key);
  const server = createServer(async (request, response) => {
    const answer = (status: number, body: object) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const token = request.headers.authorization?.replace(/^Bearer /u, "") ?? "";
    const signed = async (typ: string) => {
      const { payload } = await jwtVerify(token, world.publicKey, {
        typ,
        audience: "clockgrove-media-desk",
        requiredClaims: ["iss", "sub", "iat", "exp", "jti"],
      });
      return { ...payload, owner: `${payload.iss} ${payload.sub}` };
    };
    if (state.down) return answer(503, { error: "down" });
    try {
      if (request.url === "/intake/answer") {
        const { owner, upload } = (await signed("media-answer+jwt")) as Record<string, unknown>;
        const item = itemOf(owner, upload);
        return answer(200, { item, ...(answers.get(item) ?? { status: "waiting" }) });
      }
      if (request.url === "/file") {
        const claims = (await signed("media-file+jwt")) as Record<string, unknown>;
        if (asked.some(({ jti }) => jti === claims.jti)) throw new Error("already used");
        asked.push(claims);
        const file = files.get(String(claims.item));
        if (!file?.owner.startsWith(`${claims.iss} `)) return answer(404, { error: "not-found" });
        response.writeHead(200, {
          "content-type": "image/jpeg",
          "content-length": file.bytes.length,
        });
        return response.end(file.bytes);
      }
      if ((request.url === "/paintings" || request.url === "/why-strips") && state.art) {
        const sent = await fetch(state.art + request.url, {
          method: "POST",
          headers: {
            authorization: request.headers.authorization ?? "",
            "content-type": "application/json",
          },
          body: JSON.stringify(await json(request)),
        });
        return answer(sent.status, (await sent.json()) as object);
      }
      if (request.url === "/radio" && state.radio) {
        if (state.stallRadio) return;
        const play = { body: await json(request), status: 0 };
        state.plays.push(play);
        const sent = await fetch(state.radio + "/radio", {
          method: "POST",
          headers: {
            authorization: request.headers.authorization ?? "",
            "content-type": "application/json",
          },
          body: JSON.stringify(play.body),
        });
        play.status = sent.status;
        const result = (await sent.json()) as { transcript?: typeof state.transcript };
        state.transcript = result.transcript ?? [];
        return answer(sent.status, result);
      }
      if (request.url === "/pictures") {
        const { owner, media } = (await signed("media-pass+jwt")) as Record<string, unknown>;
        if (!String(media).split(" ").includes("picture")) throw new Error("not in the pass");
        const body = (await json(request)) as { answer: unknown; format?: string };
        const seen = decodePrivateGameAnswer(body.answer);
        drawn.push({ owner: String(owner), answer: seen });
        const alt = seen.look.ok ? `You are in ${seen.look.name}.` : "";
        if (body.format === "png")
          return answer(200, {
            type: "image/png",
            image:
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC",
            alt,
          });
        return answer(200, { type: "image/svg+xml", svg: "<svg/>", alt });
      }
      if (request.url === "/erase") {
        const { owner, item } = (await signed("media-erase+jwt")) as Record<string, unknown>;
        await state.meanwhile();
        const file = files.get(String(item));
        if (file && file.owner !== owner) return answer(404, { error: "not-found" });
        files.delete(String(item));
        answers.delete(String(item));
        erased.push(String(item));
        return answer(200, { erased: true });
      }
      if (request.url !== "/intake") return answer(404, { error: "not-found" });
      const intake = { claims: {} as Record<string, unknown>, bytes: Buffer.alloc(0) };
      intakes.push(intake);
      const claims = (await signed("media-intake+jwt")) as Record<string, unknown>;
      const used = intakes.some((one) => one.claims.jti === claims.jti);
      if (used) return answer(401, { error: "media-refused", category: "ticket" });
      intake.claims = claims;
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of request) chunks.push(chunk as Buffer);
      } finally {
        intake.bytes = Buffer.concat(chunks);
      }
      const { owner, iss, sub, kind, keep, jti } = claims;
      const item = itemOf(owner, jti);
      const refusal = state.refuses ?? { category: "personal-text", reason: PERSONAL_TEXT };
      const refused = state.refuses !== undefined || intake.bytes.includes("personal");
      if (!refused) files.set(item, { owner: String(owner), bytes: intake.bytes });
      const kept = { item, kind, keep, words: words(), aud: iss, sub };
      const passed = async () => ({
        status: "passed",
        receipt: await (state.receipt?.(item) ?? receipt(kept)),
      });
      const said = refused ? { status: "refused", ...refusal } : await passed();
      answers.set(item, said);
      if (state.silent) return request.socket.destroy();
      return refused
        ? answer(422, { error: "media-refused", ...refusal })
        : answer(200, { ...said, item });
    } catch {
      return answer(401, { error: "invalid-request" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    state,
    files,
    answers,
    erased,
    asked,
    worldKey: await exportJWK(world.publicKey),
    drawn,
    intakes,
    receipt,
    async remove(item: string) {
      const { aud, sub } = answers.get(item)
        ? (await jwtVerify(String(answers.get(item)?.receipt), desk.publicKey)).payload
        : {};
      if (typeof aud !== "string" || !sub) throw new Error("Missing receipt");
      files.delete(item);
      answers.delete(item);
      return createTicketBook({
        worldKey: await exportJWK(world.publicKey),
        deskKey: await exportJWK(desk.privateKey),
      }).signGone({ world: aud, sender: sub, item });
    },
    settings: {
      MEDIA_DESK: JSON.stringify({ url, publicKey: desk.publicJwk }),
      MEDIA_DESK_SIGNING_JWK: JSON.stringify(world.privateJwk),
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
