// The built-in test issuer (issue 669): the engine's tests and `pnpm dev:world` sign tokens with an
// in-process key pair, so nothing needs a real provider or the network. The runtime only ever sees
// its public keys, through a `test` entry in `TRUSTED_ISSUERS`, honoured in `local` and `ci` alone.
// Never exported from the production entry point.
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT, UnsecuredJWT } from "jose";
import type { TrustedIssuerSetting } from "../src/trusted-issuers.js";

export const TEST_ISSUER = "https://issuer.clockgrove.test";
export const TEST_AUDIENCE = "clockgrove-world";

export interface MintOptions {
  /** Seconds since the epoch; the wall clock by default. */
  readonly issuedAt?: number;
  /** Lifetime in seconds; five minutes by default (tokens are short-lived). */
  readonly expiresIn?: number;
  readonly audience?: string;
  readonly issuer?: string;
  readonly claims?: Readonly<Record<string, unknown>>;
}

export interface TestIssuer {
  readonly issuer: string;
  readonly audience: string;
  /** The `TRUSTED_ISSUERS` entry that makes a runtime trust this issuer. */
  readonly setting: Extract<TrustedIssuerSetting, { kind: "test" }>;
  mint(subject: string, options?: MintOptions): Promise<string>;
  /** The same claims with `alg: none`: a token every runtime must refuse. */
  mintUnsigned(subject: string, options?: MintOptions): string;
}

export async function createTestIssuer(
  issuer = TEST_ISSUER,
  audience = TEST_AUDIENCE,
): Promise<TestIssuer> {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const kid = crypto.randomUUID();
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig" };
  const payload = (subject: string, options: MintOptions) => {
    const issuedAt = options.issuedAt ?? Math.floor(Date.now() / 1000);
    return {
      claims: { ...options.claims } as JWTPayload,
      issuedAt,
      expiresAt: issuedAt + (options.expiresIn ?? 300),
      issuer: options.issuer ?? issuer,
      audience: options.audience ?? audience,
      subject,
    };
  };
  return {
    issuer,
    audience,
    setting: { kind: "test", issuer, audience, jwks: { keys: [jwk] } },
    async mint(subject, options = {}) {
      const p = payload(subject, options);
      return new SignJWT(p.claims)
        .setProtectedHeader({ alg: "ES256", kid })
        .setIssuer(p.issuer)
        .setAudience(p.audience)
        .setSubject(p.subject)
        .setIssuedAt(p.issuedAt)
        .setExpirationTime(p.expiresAt)
        .sign(privateKey);
    },
    mintUnsigned(subject, options = {}) {
      const p = payload(subject, options);
      return new UnsecuredJWT(p.claims)
        .setIssuer(p.issuer)
        .setAudience(p.audience)
        .setSubject(p.subject)
        .setIssuedAt(p.issuedAt)
        .setExpirationTime(p.expiresAt)
        .encode();
    },
  };
}
