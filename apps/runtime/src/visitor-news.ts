// `visitor.news` (issue 2086): how a storyteller that will not stay connected registers, over MCP
// Events, to hear that a visitor has news. The SDK checks the address and signs what is sent to it;
// the registration itself is kept beside the visitor's agreement (world-news.ts) for as long as their
// game lasts, and the cron sends the signals (news-signals.ts). docs/protocols/world-news.md.

import { generateDataKey, type WebCryptoKeyring } from "@clockgrove/persistence";
import { fromJsonSchema } from "@modelcontextprotocol/server";
import {
  EVENTS_UNSUBSCRIBE_METHOD,
  EventsError,
  EventsExtension,
  type EventsOptions,
  type WebhookSender,
} from "@modelcontextprotocol/server/ext/events";
import { base64url, EncryptJWT, jwtDecrypt } from "jose";
import { now, toPlatform } from "./clock.js";
import { type ClientSending, clientSender } from "./visitor-webhooks.js";
import { NEWS_EVENT, WORLD_NEWS_ADDRESS_ROUTE } from "./world-news-kinds.js";

/**
 * The SDK needs a date by which to renew. Nothing here ends then: it is the longest a town may keep an
 * idle world (`person_idle_days`, db/schema/27_kept_worlds.sql), as a registration lasts as long as the game.
 */
const LASTING_MS = 36_500 * 24 * 60 * 60 * 1000;
const SEALED = "clockgrove-news-address+jwt";
const encoder = new TextEncoder();

/** Where a storyteller asked to be told, and the secret it chose to check signatures with. */
export interface NewsAddress {
  readonly id: string;
  readonly url: string;
  readonly secret: string;
}

const aad = (kekId: string) => encoder.encode(`${SEALED}:${kekId}`);

/**
 * Seals under a key of its own, wrapped by the keyring's current one: `<key id>.<wrapped key>.<JWE>`.
 * Changing any other secret, or adding a key to the ring, leaves it readable.
 */
async function sealNewsAddress(
  { id, url, secret }: NewsAddress,
  keyring: WebCryptoKeyring,
): Promise<string> {
  const { currentKekId } = keyring;
  const key = await generateDataKey();
  const jwe = await new EncryptJWT({ url, secret })
    .setProtectedHeader({ alg: "dir", enc: "A256GCM", typ: SEALED })
    .setSubject(id)
    .encrypt(key);
  const wrapped = await keyring.wrap(currentKekId, key, aad(currentKekId));
  return `${currentKekId}.${base64url.encode(wrapped)}.${jwe}`;
}

/** The address `sealed` holds; undefined when the keyring no longer has its key, or did not seal it. */
export async function openNewsAddress(
  sealed: string,
  keyring: WebCryptoKeyring,
): Promise<NewsAddress | undefined> {
  const [kekId = "", wrapped = "", ...jwe] = sealed.split(".");
  try {
    const key = await keyring.unwrap(kekId, base64url.decode(wrapped), aad(kekId));
    const { payload } = await jwtDecrypt<{ url: string; secret: string }>(jwe.join("."), key, {
      keyManagementAlgorithms: ["dir"],
      contentEncryptionAlgorithms: ["A256GCM"],
      typ: SEALED,
    });
    return { id: payload.sub!, url: payload.url, secret: payload.secret };
  } catch {
    return undefined;
  }
}

/** `sealed`, its key wrapped again by the keyring's current one, so that the old one can be retired. */
export async function resealNewsAddress(
  sealed: string,
  keyring: WebCryptoKeyring,
): Promise<string> {
  const { currentKekId } = keyring;
  const [kekId = "", wrapped = "", ...jwe] = sealed.split(".");
  const anew = await keyring.rewrap({ aad }, kekId, base64url.decode(wrapped), currentKekId);
  return [currentKekId, base64url.encode(anew), ...jwe].join(".");
}

const payloadSchema = fromJsonSchema<{ handle: string }>({
  type: "object",
  properties: { handle: { type: "string" } },
  required: ["handle"],
  additionalProperties: false,
});

export function registerNewsEvent(
  extension: EventsExtension,
  inputSchema?: ReturnType<typeof fromJsonSchema<Record<string, unknown>>>,
) {
  return extension.registerEvent(NEWS_EVENT, {
    emitOnly: true,
    replay: false,
    delivery: { poll: false, push: false },
    description:
      "There is news this visitor agreed to be told of (POST /v1/runtime/visitors/news, or a guest's `news` tool). It says nothing else: read their account from where you left off. handle is the subscription's id. Subscribe once at an https address on an origin this world's operator listed: it lasts as long as their game, with nothing to renew.",
    ...(inputSchema && { inputSchema }),
    payloadSchema,
  });
}

/** One MCP Events request for `visitor.news`, as its caller sent it. */
export interface NewsCall {
  readonly method: string;
  readonly runtime: (request: Request) => Promise<Response>;
  /** The visitor's own token and the world it plays in. */
  readonly visitor: () => Promise<{ readonly token: string; readonly scope: object }>;
  readonly principal: string;
  readonly sending: ClientSending;
  /** The keyring that seals the address; absent, none can be registered. */
  readonly keys?: (() => Promise<WebCryptoKeyring>) | undefined;
}

/** The SDK's webhook options for `visitor.news`, which keep each registration with the visitor's agreement. */
export function newsWebhooks(call: NewsCall): EventsOptions {
  const { keys } = call;
  const ask = async (change: { register?: string; end?: string }) => {
    const { token, scope } = await call.visitor().catch((error: unknown) => {
      throw error instanceof EventsError ? error : new EventsError("forbidden", "No such visitor");
    });
    const response = await call.runtime(
      new Request(`https://world-mcp.internal${WORLD_NEWS_ADDRESS_ROUTE}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ scope: { version: 1, ...scope }, ...change }),
      }),
    );
    if (response.ok) return ((await response.json()) as { status: string }).status;
    throw new EventsError(
      response.status === 429 || response.status === 409 ? "resourceExhausted" : "forbidden",
      "News is not sent for this visitor",
    );
  };
  const lasting = () => ({
    createdAt: toPlatform(now()),
    expiresAt: toPlatform(now()) + LASTING_MS,
  });
  return {
    getPrincipal: () => call.principal,
    webhookTtlMs: LASTING_MS,
    webhookRetryDelaysMs: [],
    webhookSender: clientSender(call.sending),
    webhookStore: {
      // Asked before the SDK posts to a new address, so only the visitor's own token makes it post.
      // A registration is always made again whole, so the address is checked again too.
      async get(id) {
        if (!keys) throw new EventsError("forbidden", "News signals are not set up");
        if (call.method !== EVENTS_UNSUBSCRIBE_METHOD) {
          await ask({});
          return undefined;
        }
        return {
          id,
          principal: call.principal,
          name: NEWS_EVENT,
          arguments: {},
          url: "",
          secret: "",
          ...lasting(),
        };
      },
      async put({ id, url, secret }) {
        await ask({ register: await sealNewsAddress({ id, url, secret }, await keys!()) });
      },
      delete: async (id) => (await ask({ end: id })) === "ended",
      async *listByName() {},
    },
  };
}

/**
 * Posts one signal to `address` as the SDK signs and shapes it, and answers how that went. It names the
 * visitor by the subscription's id alone, and `eventId` is the caller's to make meaningless.
 */
export async function sendNews(
  address: NewsAddress,
  eventId: string,
  at: Date,
  sender: WebhookSender,
): Promise<"sent" | "gone" | "failed"> {
  const createdAt = toPlatform(now());
  const record = {
    ...address,
    principal: "",
    name: NEWS_EVENT,
    arguments: {},
    createdAt,
    expiresAt: createdAt + LASTING_MS,
  };
  let status = 0;
  const extension = new EventsExtension({
    getPrincipal: () => record.principal,
    webhookTtlMs: LASTING_MS,
    webhookRetryDelaysMs: [],
    async webhookSender(request) {
      const outcome = await sender(request);
      if ("status" in outcome) status = outcome.status;
      return outcome;
    },
    webhookStore: {
      get: async () => record,
      put: async () => undefined,
      delete: async () => true,
      async *listByName() {
        yield record;
      },
    },
  });
  const event = registerNewsEvent(extension);
  await event.emit({ eventId, timestamp: at.toISOString(), data: { handle: address.id } });
  await extension.settled();
  return status === 410 ? "gone" : status >= 200 && status < 300 ? "sent" : "failed";
}
