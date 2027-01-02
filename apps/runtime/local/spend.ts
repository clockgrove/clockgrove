import { randomUUID } from "node:crypto";
import { TransformStream } from "node:stream/web";

import {
  OPUS_5_5_PRICE,
  PPLX_DECIDER_MODEL,
  PPLX_DECIDER_PRICE_CEILING,
} from "@clockgrove/model-gateway";

type Judge = {
  model: string;
  modelAlias: string;
  priceUsdPerMTok?: { input: number; output: number } | undefined;
};

function enginePrice(model: string) {
  if (model === "anthropic/claude-opus-5.5") return OPUS_5_5_PRICE;
  if (model === PPLX_DECIDER_MODEL) return PPLX_DECIDER_PRICE_CEILING;
  return undefined;
}

// The local Decider ceiling also covers the v1.2 judge used by existing worlds.
export function pricedJudge<T extends Judge>(judge: T) {
  const priceUsdPerMTok =
    judge.priceUsdPerMTok ??
    (judge.model === "perplexity/pplx-decider-v1.2"
      ? PPLX_DECIDER_PRICE_CEILING
      : enginePrice(judge.model));
  if (!priceUsdPerMTok) throw new Error("Unknown local judge price for " + judge.model);
  return { ...judge, priceUsdPerMTok };
}

const GATEWAY = "https://ai-gateway.vercel.sh";

// Reject even a credential echoed across two stream chunks. Hold only a possible prefix, so
// ordinary SSE events arrive immediately and the gateway's first-byte timeout still works.
function guardResponse(key: string) {
  const secret = Buffer.from(key);
  let pending = Buffer.alloc(0);
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const bytes = Buffer.concat([pending, chunk]);
      if (bytes.includes(secret)) throw new Error("gateway response rejected");
      let length = Math.min(secret.length - 1, bytes.length);
      while (length && !bytes.subarray(-length).equals(secret.subarray(0, length))) length--;
      const end = bytes.length - length;
      if (end) controller.enqueue(bytes.subarray(0, end));
      pending = bytes.subarray(end);
    },
    flush(controller) {
      if (pending.length) controller.enqueue(pending);
    },
  });
}

/** Marks a spend-host request as the referee's, so its costs are also told apart. */
export const SPEND_FOR = "x-clockgrove-spend-for";

/** One account in the Node host, shared even across Worker isolates and actor restarts. */
export function localSpend(
  key: string | undefined,
  capMicrousd: number,
  owner: string,
  gatewayOrigin?: string,
  settings?: {
    gateway: "vercel" | "openrouter";
    moderation: Judge | undefined;
    crisis: Judge | undefined;
  },
) {
  const origin = settings?.gateway === "openrouter" ? "https://openrouter.ai" : GATEWAY;
  if (gatewayOrigin !== undefined && !/^http:\/\/127\.0\.0\.1:\d+$/u.test(gatewayOrigin))
    throw new Error("Only a loopback test gateway is supported");
  let spentMicrousd = 0;
  let refused = false;
  let refusedCalls = 0;
  const active = new Map<string, { ceiling: number; sent: boolean; referee: boolean }>();
  const code = "spend-cap-reached";
  // The referee's own calls, apart from the session total the cap holds: what the provider
  // reported it cost, and calls it never priced (failed, lost, still open, or priced only from
  // the tariff), whose reservation or calculated amount still holds against the cap.
  const referee = { pricedMicrousd: 0, pricedCalls: 0, unpricedCalls: 0, refusedCalls: 0 };

  function reserve(ceiling: number) {
    if (!Number.isSafeInteger(ceiling) || ceiling <= 0 || ceiling > capMicrousd - spentMicrousd) {
      refusedCalls++;
      refused = true;
      return false;
    }
    refused = false;
    spentMicrousd += ceiling;
    return true;
  }

  // The command has its own provider adapter. It needs no reusable gateway reservation id.
  function reserveMedia(ceiling: number) {
    if (!reserve(ceiling)) return undefined;
    let settled = false;
    return (cost: unknown) => {
      if (settled) return;
      settled = true;
      if (typeof cost === "number" && Number.isSafeInteger(cost) && cost >= 0 && cost <= ceiling)
        spentMicrousd += cost - ceiling;
    };
  }

  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin === "https://spend") {
      if (url.pathname === "/status" && request.method === "GET") {
        if (request.headers.get("authorization") !== `Bearer ${owner}`)
          return new Response(null, { status: 403 });
        if (url.searchParams.get("for") === "referee") {
          const open = [...active.values()].filter((reservation) => reservation.referee).length;
          return Response.json(
            { ...referee, unpricedCalls: referee.unpricedCalls + open },
            { headers: { "cache-control": "no-store" } },
          );
        }
        return Response.json(
          {
            capMicrousd,
            spentMicrousd,
            refusedCalls,
            code: refused || spentMicrousd >= capMicrousd ? code : null,
          },
          { headers: { "cache-control": "no-store" } },
        );
      }
      if (request.method === "POST" && url.pathname === "/reserve") {
        const feature = request.headers.get(SPEND_FOR);
        const forReferee = feature === "referee";
        const { model, input, output, decisionAlias } = (await request.json()) as {
          decisionAlias?: string;
          model: string;
          input: number;
          output: number;
        };
        // Independent features may use identical model ids and aliases at different rates.
        const configured =
          feature === "speech-crisis-referral" || feature === "crisis-referral"
            ? settings?.crisis
            : feature === "personal-details" || feature === "moderation-shadow"
              ? settings?.moderation
              : undefined;
        const judge =
          configured && configured.model === model && configured.modelAlias === decisionAlias
            ? configured
            : undefined;
        const price = judge
          ? judge.priceUsdPerMTok
          : gatewayOrigin !== undefined
            ? { input: 0, output: 50 }
            : enginePrice(model);
        const ceiling =
          price && input >= 0 && output > 0
            ? Math.ceil(input * price.input + output * price.output)
            : 0;
        // No await between checking and charging. A lost settlement keeps its whole ceiling.
        // A missing tariff or malformed estimate cannot tell us the cap is spent.
        const free = judge && price?.input === 0 && price.output === 0 && input >= 0 && output > 0;
        if (!Number.isSafeInteger(ceiling) || (ceiling <= 0 && !free))
          return Response.json({ code: "unavailable" }, { status: 400 });
        if (!free && !reserve(ceiling)) {
          if (forReferee) referee.refusedCalls++;
          return Response.json({ code }, { status: 402 });
        }
        const id = randomUUID();
        active.set(id, { ceiling, sent: false, referee: forReferee });
        return Response.json({ id, price });
      }
      if (request.method === "POST" && url.pathname === "/settle") {
        const { id, costMicrousd, reportedMicrousd } = (await request.json()) as {
          id: string;
          costMicrousd: number | null;
          reportedMicrousd?: number | null;
        };
        const reservation = active.get(id);
        if (reservation) {
          active.delete(id);
          const known = (value: number | null | undefined): value is number =>
            typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
          // The cap settles with any known cost, a tariff estimate included.
          if (known(costMicrousd)) spentMicrousd += costMicrousd - reservation.ceiling;
          // The referee's spend is only what the gateway itself reported.
          if (reservation.referee && known(reportedMicrousd) && reportedMicrousd === costMicrousd) {
            referee.pricedMicrousd += reportedMicrousd;
            referee.pricedCalls++;
          } else if (reservation.referee) referee.unpricedCalls++;
        }
        return new Response(null, { status: 204 });
      }
    }

    const reservation = active.get(request.headers.get("x-clockgrove-reservation") ?? "");
    if (
      request.method !== "POST" ||
      !key ||
      url.origin !== origin ||
      !reservation ||
      reservation.sent
    )
      return new Response(null, { status: 403 });
    reservation.sent = true;
    try {
      const headers = new Headers();
      for (const [name, value] of request.headers)
        if (
          name.startsWith("ai-") ||
          name.startsWith("x-ai-") ||
          name === "content-type" ||
          name === "user-agent"
        )
          headers.set(name, value);
      headers.set("authorization", `Bearer ${key}`);
      const response = await fetch((gatewayOrigin ?? origin) + url.pathname, {
        method: "POST",
        redirect: "error",
        headers,
        body: await request.arrayBuffer(),
        signal: request.signal,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return new Response(null, { status: response.status });
      }
      return new Response(response.body.pipeThrough(guardResponse(key)), {
        headers: {
          "content-type": response.headers.get("content-type")?.startsWith("text/event-stream")
            ? "text/event-stream"
            : "application/json",
        },
      });
    } catch {
      return new Response(null, { status: 502 });
    }
  };
  return Object.assign(handle, { reserveMedia });
}
