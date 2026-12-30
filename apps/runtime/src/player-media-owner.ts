import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { decodeOpaqueId, exactKeys, literal, literalVersion, record } from "@clockgrove/contracts";
import { mediaId } from "./player-media.js";
import { playerMediaStore } from "./player-media-store.js";

export const MEDIA_OWNER_ROUTE = "/v1/runtime/media/owner";

// The secret names its own world, which covers the private worlds started from it. No request field
// can select another account.
function account(secret: string | undefined, request: Request) {
  if (!secret) return;
  try {
    const { tenantId, worldId, token } = record(JSON.parse(secret), "owner");
    if (typeof token !== "string" || !token.trim()) return;
    const expected = Buffer.from("Bearer " + token);
    const actual = Buffer.from(request.headers.get("authorization") ?? "");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return;
    return {
      tenantId: decodeOpaqueId(tenantId, "TenantId"),
      worldId: decodeOpaqueId(worldId, "WorldId"),
    };
  } catch {
    return;
  }
}

function action(value: unknown) {
  const input = record(value, "media");
  literalVersion(input.version, 1, "media.version");
  const op = literal(input.op, ["report", "decide", "erase"], "media.op");
  const fields = op === "report" ? [] : op === "erase" ? ["item"] : ["appealToken", "decision"];
  exactKeys(input, ["version", "op", ...fields], [], "media");
  if (op === "report") return { op } as const;
  if (op === "erase") return { op, item: mediaId(input.item, "media.item", "item id") } as const;
  return {
    op,
    appealToken: mediaId(input.appealToken, "media.appealToken", "appeal token"),
    decision: literal(input.decision, ["upheld", "overturned"], "media.decision"),
  } as const;
}

export async function answerMediaOwner(
  request: Request,
  secret: string | undefined,
  connect: Parameters<typeof playerMediaStore>[0],
  finish: (item: string) => Promise<unknown>,
): Promise<Response> {
  const reply = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { "cache-control": "no-store" } });
  const scope = account(secret, request);
  if (!scope) return reply({ error: "media_owner_refused" }, 401);
  let input: ReturnType<typeof action>;
  try {
    input = action(await request.json());
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }
  const store = playerMediaStore(connect, scope, 0);
  if (input.op === "report") return reply(await store.report());
  if (input.op === "decide")
    return (await store.decide(input.appealToken, input.decision))
      ? reply({ status: input.decision })
      : reply({ error: "media_appeal_not_found" }, 404);
  if (!(await store.queue(input.item))) return reply({ error: "media_item_not_found" }, 404);
  // The durable queue owns retries even if this request ends here.
  await finish(input.item);
  return reply({ queued: true }, 202);
}
