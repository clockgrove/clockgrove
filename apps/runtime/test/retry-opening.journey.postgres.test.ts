// test-tier: 1
// test-seconds: 5
// test-claim: A join completed by play_act retry gives the authored opening before the first look and in recap.
// test-reason: Lose command replies at the transport boundary after a real runtime commit and replay its receipt.
import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished } from "vitest";
import { handleGuestMcpRequest } from "../src/guest-mcp.js";
import { guestWorlds } from "./guest-shared-world.js";
import type { Body } from "./lighthouse-world.js";
import { playOverHttp } from "./play-over-http.js";

it("opens on retry after the original join replies are lost", async () => {
  const opening = "The lamp is out.";
  const { world, call } = await (await guestWorlds(onTestFinished))("retry", true, undefined, {
    policy: { opening },
  });
  const retrySecret = randomUUID();
  const attempt = async (name: string, args: object) => {
    const request = new Request("https://world.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const response = await handleGuestMcpRequest(request, {
      ownOrigin: "https://world.example",
      retrySecret,
      games: (r) => fetch(new Request(world.origin + new URL(r.url).pathname, r)),
      runtime: async (r) => {
        const result = await playOverHttp(r, (sent) =>
          fetch(new Request(world.origin + new URL(sent.url).pathname, sent)),
        );
        if (name === "play_join" && r.url.endsWith("/commands") && result.ok) {
          await result.text();
          throw new Error("reply lost");
        }
        return result;
      },
    });
    const reply = (await response.json()) as Body;
    expect(reply.error).toBeUndefined();
    return JSON.parse(reply.result.content[0].text);
  };
  const { token, retry } = await attempt("play_join", {});
  expect(retry).toEqual(expect.any(String));
  const joined = await attempt("play_act", { token, retry });
  expect(joined).toMatchObject({ opening, look: { place: { id: "beacon.hall" } } });
  expect(Object.keys(joined).indexOf("opening")).toBeLessThan(Object.keys(joined).indexOf("look"));
  expect((await call("play_recap", { token })).value.opening).toBe(opening);
  expect(await attempt("play_act", { token, retry })).not.toHaveProperty("opening");
});
