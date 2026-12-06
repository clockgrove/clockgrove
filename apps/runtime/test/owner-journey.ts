// The test owner's journey, run against a hosted environment by the cloud suite and
// against a local world by ./owner-journey.journey.postgres.test.ts: a short-lived token of a
// shared-key issuer reads the fixture world's status through the client SDK, and the same request is
// refused once the token expires.
import { randomUUID } from "node:crypto";
import { decodeBrowserScope } from "@clockgrove/contracts";
import { expect } from "vitest";
import { ApiRefusal, WorldClient } from "../../../packages/client/src/index.js";
import { mintTestOwnerToken } from "../local/hosted-fixture.js";

export interface OwnerJourney {
  /** The runtime's origin. */
  readonly origin: string;
  /** The shared-key issuer the runtime trusts for the owner. */
  readonly issuer: { readonly issuer: string; readonly audience: string };
  readonly subject: string;
  /** `TRUSTED_ISSUER_KEYS`: issuer → base64url shared key. */
  readonly keys: string;
  readonly scope: {
    readonly tenantId: string;
    readonly worldId: string;
    readonly timelineId: string;
    readonly spaceId: string;
  };
  /** The token's lifetime in seconds. */
  readonly lifetimeSeconds: number;
}

/**
 * Runs the journey and returns the correlation ID the answered request carried (`x-correlation-id`),
 * for a caller that can read the runtime's log to find it there.
 */
export async function ownerJourney(journey: OwnerJourney): Promise<string> {
  const { token, expiresAt } = await mintTestOwnerToken(
    journey.issuer,
    journey.subject,
    journey.keys,
    journey.lifetimeSeconds,
  );
  const correlations: string[] = [];
  const world = new WorldClient(journey.origin, {
    fetch: (url, init) => {
      const correlationId = randomUUID();
      correlations.push(correlationId);
      const headers = new Headers(init?.headers);
      headers.set("x-correlation-id", correlationId);
      return fetch(url, { ...init, headers });
    },
  });
  const scope = decodeBrowserScope(journey.scope);
  const read = () => world.readWorldStatus(async () => token, scope, AbortSignal.timeout(30_000));
  // The SDK refuses an answer about any other scope than the one asked for.
  expect(await read()).toMatchObject(journey.scope);
  // The runtime allows no clock tolerance, so expiry is exact at `exp`.
  const wait = expiresAt * 1000 + 2_000 - Date.now();
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, wait)));
  const refused = await read().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(ApiRefusal);
  expect((refused as ApiRefusal).status).toBe(401);
  const answered = correlations[0];
  if (answered === undefined) throw new Error("the journey sent no request");
  return answered;
}
