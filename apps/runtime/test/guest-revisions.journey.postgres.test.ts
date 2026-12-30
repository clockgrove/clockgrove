// test-tier: 1
// test-seconds: 8
// test-reason: Real MCP calls and their PostgreSQL receipts
// test-claim: Concurrent acts and later keyed repeats each name their own committed revision.
import { livingAnswers } from "@clockgrove/contracts/client";
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

it("returns each walker's own revision through concurrent play and retry", async ({
  onTestFinished,
}) => {
  const host = await (await guestWorlds(onTestFinished))("walkers", true, undefined, {
    time: "play",
  });
  const { call } = host;
  const walk = async ({ token, personaId }: { token: string; personaId: string }) => {
    const args = { token, key: "first", action: { kind: "go", exit: "north" } };
    const send = async () => {
      const { structured } = await call("play_act", args);
      const { outcome } = livingAnswers.play_act(structured, "play_act");
      if (outcome.status !== "committed") throw new Error(outcome.status);
      return outcome.revision;
    };
    return { personaId, revision: await send(), send };
  };
  const hostPlayer = (await call("play_start")).value;
  const friend = (await call("play_join", { invitation: hostPlayer.invitation })).value;
  const answers = await Promise.all([walk(hostPlayer), walk(friend)]);
  const receipts = await journalOf(host).read(
    `SELECT e.attribution->>'personaId' AS walker, r.result #>> '{value,revision}' AS revision
     FROM clockgrove.events e JOIN clockgrove.command_receipts r USING (tenant_id, command_id)
     WHERE e.event_type = 'VisitorTransition' AND e.payload->>'spaceId' = 'beacon.gallery'`,
  );
  expect(receipts).toHaveLength(2);
  expect(new Set(receipts.map((row) => row.revision)).size, JSON.stringify(receipts)).toBe(2);
  for (const answer of answers) {
    const stored = receipts.find((row) => row.walker === answer.personaId)?.revision;
    expect(stored).toMatch(/^\d+$/);
    expect(answer.revision).toBe(stored);
    expect(await answer.send()).toBe(stored);
  }
});
