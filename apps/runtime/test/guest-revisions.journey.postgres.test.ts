// test-tier: 1
// test-seconds: 8
// test-reason: Real MCP calls and their PostgreSQL receipts
// test-claim: Concurrent acts and later keyed repeats each name their own receipt through speech and movement.
import { livingAnswers } from "@clockgrove/contracts/client";
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

it("returns each guest’s own change number through concurrent talk, movement and retry", async ({
  onTestFinished,
}) => {
  const host = await (await guestWorlds(onTestFinished))("walkers", true, undefined, {
    time: "play",
  });
  const { call } = host;
  const act = async (
    { token, personaId }: { token: string; personaId: string },
    action: { kind: string; exit?: string; personId?: string; text?: string },
  ) => {
    const args = { token, key: action.kind, action };
    const send = async () => {
      const { structured } = await call("play_act", args);
      const { outcome } = livingAnswers.play_act(structured, "play_act");
      if (outcome.status !== "committed") throw new Error(outcome.status);
      return { revision: outcome.revision, changeNumber: outcome.changeNumber };
    };
    return { personaId, ...(await send()), send };
  };
  const hostPlayer = (await call("play_start")).value;
  const friend = (await call("play_join", { invitation: hostPlayer.invitation })).value;
  const numbers = new Set<string>();
  for (const action of [
    { kind: "talk", personId: "beacon.master", text: "Good morning." },
    { kind: "go", exit: "north" },
  ]) {
    const answers = await Promise.all([act(hostPlayer, action), act(friend, action)]);
    const receipts = await journalOf(host).read(
      `SELECT e.attribution->>'personaId' AS player, r.result #>> '{value,revision}' AS revision,
        r.result #>> '{value,changeNumber}' AS number
       FROM clockgrove.events e JOIN clockgrove.command_receipts r USING (tenant_id, command_id)
       WHERE ${action.kind === "talk" ? "e.event_type = 'VisitorSpeech' AND e.payload->>'text' = 'Good morning.'" : "e.event_type = 'VisitorTransition' AND e.payload->>'spaceId' = 'beacon.gallery'"}`,
    );
    expect(receipts).toHaveLength(2);
    if (action.kind === "go")
      expect(new Set(receipts.map((row) => row.revision)).size, JSON.stringify(receipts)).toBe(2);
    for (const answer of answers) {
      const stored = receipts.find((row) => row.player === answer.personaId)!;
      expect(stored.revision).toMatch(/^\d+$/);
      expect(stored.number).toMatch(/^\d+$/);
      numbers.add(String(stored.number));
      const expected = { revision: stored.revision, changeNumber: stored.number };
      expect(answer).toMatchObject(expected);
      expect(await answer.send()).toEqual(expected);
    }
  }
  expect(numbers.size).toBe(4);
});
