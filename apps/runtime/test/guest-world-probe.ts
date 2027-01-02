import { randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import { expect } from "vitest";

// A world without a guest issuer challenges initialize but answers stateless play calls.
export async function guestTool(origin: string, name: string, args: Record<string, unknown>) {
  const response = await fetch(`${origin}/mcp`, {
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
  if (!response.ok) throw new Error(name + " HTTP " + response.status);
  return ((await response.json()) as { result: Awaited<ReturnType<Client["callTool"]>> }).result;
}

export async function guestWorldProbe(
  origin: string,
  policy: { privateGuests?: boolean; sharedGuests?: boolean } | undefined,
  issuer: { aud: string; iss: string },
) {
  async function play(name: string, args: Record<string, unknown>) {
    const result = await guestTool(origin, name, args);
    const { text } = (result.content as { text: string }[])[0]!;
    return { failed: result.isError === true, value: JSON.parse(text) };
  }

  async function call(name: string, args: Record<string, unknown>, refusal?: string) {
    const { failed, value } = await play(name, args);
    // Never put a whole tool reply (which can include a credential) in a failure.
    const error = failed ? value.error : undefined;
    expect(error, name).toBe(refusal);
    expect(failed, name).toBe(refusal !== undefined);
    return value;
  }

  const privateGuests = policy?.privateGuests ?? policy?.sharedGuests ?? false;
  // A shared-only town still issues a token. The start itself must refuse it.
  const guests = privateGuests || policy?.sharedGuests;
  const key = randomUUID();
  const minted = await call("play_start", { key }, guests ? "token-needed" : "guests-not-shared");
  if (!guests) {
    expect(minted.status).toBe(403);
    return "guests-not-shared";
  }
  expect(minted.status).toBe(409);
  expect(minted.token.length).toBeLessThanOrEqual(60);
  const inspection = await fetch(`${origin}/v1/guests/guest`, {
    headers: { authorization: `Bearer ${minted.token}` },
  });
  expect(inspection.status).toBe(200);
  const claims = (await inspection.json()) as { issuer: string; audience: string[] };
  expect({ aud: claims.audience, iss: claims.issuer }).toEqual({
    aud: [issuer.aud],
    iss: issuer.iss,
  });

  const { failed, value: started } = await play("play_start", {
    key,
    token: minted.token,
    entry: "one",
  });
  if (failed) {
    if (!privateGuests) {
      expect([started.status, started.error]).toEqual([403, "guests-not-shared"]);
      return "guests-not-shared";
    }
    // The tenant's owner sets the start rule independently of the pack.
    expect([started.status, started.error]).toEqual([409, "world-start-rule-unset"]);
    throw new Error("play_start: world-start-rule-unset (the owner must set the world start rule)");
  }
  const { token, world, personaId } = started;
  const privateWorldId = world.worldId;
  try {
    expect(privateGuests).toBe(true);
    expect(token.length).toBeLessThanOrEqual(60);
    expect(typeof privateWorldId).toBe("string");
    expect(started.entry).toBe("one");
    expect(typeof personaId).toBe("string");
    const before = await call("play_look", { token });
    expect(before.look.standing).toBeUndefined();
    expect(before.may.inputs).toContainEqual({ kind: "stand" });
    const instruction = { kind: "wait", perception: "arrival" };
    const acted = await call("play_act", { token, action: { kind: "stand", instruction } });
    expect(acted.outcome.status).toBe("committed");
    const changed = await call("play_look", { token });
    expect(changed.look.standing).toEqual({ private: true, instruction });
    const back = await call("play_join", { token, worldId: privateWorldId });
    expect(back.world).toEqual(world);
    expect(back.personaId).toBe(personaId);
    expect(back.look.standing).toEqual(changed.look.standing);
  } finally {
    const give = { token, privateWorldId, operation: "give-up" };
    const { confirmation } = await call("play_start", give);
    expect(typeof confirmation).toBe("string");
    const released = await call("play_start", { ...give, confirmation });
    expect(released.status).toBe("given-up");
  }
  return "given-up";
}
