import { createServer } from "node:http";
import { exportJWK, generateKeyPair, type JWK, jwtVerify, SignJWT } from "jose";

const pair = async () => {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
  const { kty, crv, x, d } = (await exportJWK(privateKey)) as JWK;
  return { publicKey, privateKey, publicJwk: { kty, crv, x }, privateJwk: { kty, crv, x, d } };
};

/**
 * A loopback media desk as a world sees it (docs/protocols/media-desk.md): it takes one page upload
 * on a ticket the world signed, passes it with `words`, answers for it only to that world and
 * sender, and erases a file only for the sender whose file it is. The desk's own checks are proved
 * in apps/media-desk/test.
 */
export async function standInDesk(words: () => string) {
  const [world, desk] = await Promise.all([pair(), pair()]);
  const files = new Map<string, { owner: string; bytes: Buffer }>();
  const answers = new Map<string, { owner: string; receipt: string }>();
  const erased: string[] = [];
  const state = { down: false };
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
        const kept = answers.get(String(ticket));
        return answer(
          200,
          kept !== undefined && kept.owner === owner
            ? { status: "passed", receipt: kept.receipt }
            : { status: "waiting" },
        );
      }
      if (request.url === "/erase") {
        const { owner, item } = (await signed("media-erase+jwt")) as Record<string, unknown>;
        const file = files.get(String(item));
        if (file && file.owner !== owner) return answer(404, { error: "not-found" });
        files.delete(String(item));
        erased.push(String(item));
        return answer(200, { erased: true });
      }
      const ticket = (await signed("media-ticket+jwt")) as Record<string, unknown>;
      const item = crypto.randomUUID();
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
      answers.set(String(ticket.jti), { owner: String(ticket.owner), receipt });
      return answer(200, { status: "passed", item });
    } catch {
      return answer(401, { error: "invalid-request" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    state,
    files,
    erased,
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
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
