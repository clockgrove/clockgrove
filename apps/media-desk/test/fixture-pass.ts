import { importJWK, type JWK, SignJWT } from "jose";

// Only the deployment fixture speaks this protocol. A world never issues a generation pass.
export async function fixturePass(key: JWK, issuer: string) {
  return new SignJWT({ media: "picture ambient_sound" })
    .setProtectedHeader({ alg: "EdDSA", typ: "media-pass+jwt" })
    .setIssuer(issuer)
    .setAudience("clockgrove-media-desk")
    .setSubject("player")
    .setIssuedAt()
    .setExpirationTime("1m")
    .setJti(crypto.randomUUID())
    .sign(await importJWK(key, "EdDSA"));
}
