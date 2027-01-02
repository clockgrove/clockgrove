import { checkCaller, type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
import { jwtVerify, SignJWT } from "jose";
import { nowDate } from "./clock.js";
import type { ErasureHooks } from "./erasure-webhooks.js";
import type { TokenVerifierPort } from "./trusted-issuers.js";

const purpose = "clockgrove-player-erasure+jwt";
const refusal = "Sign in as a player to request erasure.";
const mismatch = "Confirm erasure with the exact question for this world.";

/** Internal admission only. A pending UUID is not an erasure receipt. */
export async function requestPlayerErasure(
  client: PostgreSqlClient,
  verifier: TokenVerifierPort,
  secret: string,
  scope: { tenantId: string; town: string },
  credential: string,
  confirmation?: unknown,
  hooks?: ErasureHooks,
) {
  if (!secret) throw new Error("Erasure confirmation signing unavailable");
  const token = await verifier.verifyToken(credential).catch(() => undefined);
  if (!token || token.callerKind === "service") throw new Error(refusal);
  const caller = await checkCaller(client, token.issuer, token.subject);
  if (
    !caller ||
    caller.principalId.startsWith("guest:") ||
    caller.principalId.startsWith("system:")
  )
    throw new Error(refusal);

  const key = new TextEncoder().encode(secret);
  let prompt: unknown = null;
  if (confirmation !== undefined) {
    if (
      !confirmation ||
      typeof confirmation !== "object" ||
      Object.keys(confirmation).length !== 2 ||
      !("question" in confirmation) ||
      !("proof" in confirmation) ||
      typeof confirmation.proof !== "string" ||
      typeof confirmation.question !== "string"
    )
      throw new Error(mismatch);
    const verified = await jwtVerify(confirmation.proof, key, {
      algorithms: ["HS256"],
      typ: purpose,
      audience: scope.tenantId,
      currentDate: nowDate(),
      requiredClaims: ["exp"],
    }).catch(() => undefined);
    const signed = verified?.payload.prompt;
    if (
      !signed ||
      typeof signed !== "object" ||
      !("question" in signed) ||
      signed.question !== confirmation.question ||
      !("worldId" in signed) ||
      signed.worldId !== scope.town
    )
      throw new Error(mismatch);
    prompt = signed;
  }

  const result = await withClientTransaction(
    client,
    {
      settings: {
        "app.tenant_id": scope.tenantId,
        "app.principal_id": caller.principalId,
        "app.caller_kind": "person",
        "app.authentication_method": "issuer-token",
        "app.erasure_delivery":
          prompt && hooks?.has(token.issuer)
            ? JSON.stringify({ issuer: token.issuer, subject: token.subject })
            : "",
      },
    },
    async () => {
      const { rows } = await client.query(
        "SELECT clockgrove.request_player_erasure($1,$2,$3) AS result",
        [scope.tenantId, scope.town, prompt === null ? null : JSON.stringify(prompt)],
      );
      return (rows[0] as { result: Record<string, unknown> }).result;
    },
  );
  if (typeof result.pending === "string") return { pending: result.pending };
  if (typeof result.question !== "string") throw new Error("Missing erasure question");
  return {
    question: result.question,
    proof: await new SignJWT({ prompt: result })
      .setProtectedHeader({ alg: "HS256", typ: purpose })
      .setAudience(scope.tenantId)
      .setExpirationTime(token.expiresAt / 1000)
      .sign(key),
  };
}
