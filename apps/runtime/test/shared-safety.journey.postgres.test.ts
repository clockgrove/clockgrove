// test-tier: 1
// test-seconds: 35
// test-claim: A visitor filters a speaker and bars entry while the owner can still review the exchange and remove the speaker.
// test-reason: Guest perceptions, place rights and owner moderation share the Worker and PostgreSQL journal.
import { expect, it } from "vitest";
import { member } from "./account-tools.js";
import { line } from "./guest-shared-world.js";
import { sharedWorld } from "./shared-world.js";

for (const station of [true, false]) {
  it(`protects a visitor in the ${station ? "station" : "monastery"}`, async ({
    onTestFinished,
  }) => {
    const { call, world } = await sharedWorld(station, onTestFinished);
    const { token } = (await call("play_join")).value;
    const { token: other, personaId: personId } = (await call("play_join")).value;
    const act = async (token: string, action: object, status = "committed") => {
      const { value, text } = await call("play_act", { token, action });
      expect(value.outcome?.status, text).toBe(status);
      return value.outcome;
    };
    await act(other, { kind: "say", text: "Open the door." });
    await act(other, { kind: "say", text: "I'll break it down." });
    const read = async () => (await call("wait", { token, key: "door" })).value;
    const heard = await read();
    expect(heard.speech).toEqual([
      line(personId, "Open the door."),
      line(personId, "I'll break it down."),
    ]);
    const eventId = heard.items.at(-1).eventIds[0];
    expect(
      (await call("play_report", { token, personId, eventId, requestId: "door" })).value.received,
    ).toBe(true);
    expect((await call("play_mute", { token, personId })).value.muted).toMatchObject([
      { id: personId },
    ]);
    await act(other, { kind: "say", text: "Can you hear me?" });
    expect((await read()).speech).toEqual([]);

    const up = { kind: "go", exit: "up" };
    for (const player of [token, other]) await act(player, { kind: "go", exit: "north" });
    await act(token, up);
    await act(token, { kind: "claim" });
    await act(token, { kind: "exclude", spaceId: "beacon.tower", personaId: personId });
    expect((await act(other, up, "refused")).code).toBe("entry-denied");

    const owner = await member(world.origin, world.owner.credential);
    const scope = { version: 1, ...world.scope };
    const [report] = (await owner("moderation_reports", scope)).value.reports;
    expect(report).toMatchObject({
      text: "I'll break it down.",
      context: expect.arrayContaining(["Open the door."]),
      evidence: { personId, placeId: "beacon.hall", moment: { eventId } },
    });
    expect(
      (await owner("moderation_decide", { ...scope, id: report.id, action: "remove" })).ok,
    ).toBe(true);
    expect((await call("play_join", { token: other })).error).toBe(true);
  });
}
