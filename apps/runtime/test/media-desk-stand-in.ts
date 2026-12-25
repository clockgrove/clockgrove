import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { exportJWK, generateKeyPair, type JWK, jwtVerify, SignJWT } from "jose";

const pair = async () => {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
  const { kty, crv, x, d } = (await exportJWK(privateKey)) as JWK;
  return { publicKey, privateKey, publicJwk: { kty, crv, x }, privateJwk: { kty, crv, x, d } };
};

/**
 * A loopback media desk as a world sees it (docs/protocols/media-desk.md): it takes one upload on a
 * ticket the world signed, passes it with `words`, answers for a page's only to that world and
 * sender, names the item a ticket gives, erases a file only for the sender whose file it is, and sends
 * a file it still has on its world's signed request, taken once (`asked` keeps what each held). The desk's own checks are proved in apps/media-desk/test.
 */
export async function standInDesk(words: () => string) {
  const [world, desk] = await Promise.all([pair(), pair()]);
  const files = new Map<string, { owner: string; bytes: Buffer }>();
  /** The page uploads' kept answers by item; the real desk drops each after a day. */
  const answers = new Map<string, string>();
  const itemOf = (owner: unknown, ticket: unknown) =>
    createHash("sha256")
      .update(`${owner} ${ticket}`)
      .digest("hex")
      .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/u, "$1-$2-$3-$4-$5");
  const erased: string[] = [];
  const asked: Record<string, unknown>[] = [];
  const state = {
    down: false,
    /** What happens elsewhere while the desk is asked to erase. */
    meanwhile: async () => {},
  };
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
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
      if (request.url === "/upload/answer") {
        const { owner, ticket } = (await signed("media-answer+jwt")) as Record<string, unknown>;
        const item = itemOf(owner, ticket);
        const receipt = answers.get(item);
        return answer(
          200,
          receipt === undefined ? { item, status: "waiting" } : { item, status: "passed", receipt },
        );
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
      const ticket = (await signed("media-ticket+jwt")) as Record<string, unknown>;
      const item = itemOf(ticket.owner, ticket.jti);
      files.set(item, { owner: String(ticket.owner), bytes: Buffer.concat(chunks) });
      const receipt = await new SignJWT({
        item,
        kind: ticket.kind,
        keep: ticket.keep,
        words: words(),
      })
        .setProtectedHeader({ alg: "EdDSA", typ: "media-receipt+jwt" })
        .setIssuer("clockgrove-media-desk")
        .setAudience(String(ticket.iss))
        .setSubject(String(ticket.sub))
        .setIssuedAt()
        .setExpirationTime("7d")
        .sign(desk.privateKey);
      if (request.url === "/upload/intake") answers.set(item, receipt);
      return answer(200, { status: "passed", item, receipt });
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
    settings: {
      MEDIA_DESK: JSON.stringify({ url, publicKey: desk.publicJwk }),
      MEDIA_DESK_SIGNING_JWK: JSON.stringify(world.privateJwk),
    },
    /** What the player's browser does on the upload page the link opens. */
    upload: async (pageUrl: string, file: string, name: string) => {
      const sent = await fetch(`${url}/upload/intake`, {
        method: "POST",
        headers: { authorization: `Bearer ${new URL(pageUrl).hash.slice(1)}`, "x-file-name": name },
        body: file,
      });
      return ((await sent.json()) as { item: string }).item;
    },
    /** What an app that can send a file does itself; answers what the desk told it. */
    intake: async (deskUrl: string, ticket: string, file: string) => {
      const sent = await fetch(deskUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${ticket}` },
        body: file,
      });
      return (await sent.json()) as { item: string; receipt: string };
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
