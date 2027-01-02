// test-tier: 1
// test-seconds: 21
// test-claim: A perceived line reaches review before or after a look or act, while unseen and misattributed lines are refused.
// test-reason: Real MCP views, subscriptions and moderation share the player's PostgreSQL scene history.
import { expect, it } from "vitest";
import { member } from "./account-tools.js";
import { guestWorlds } from "./guest-shared-world.js";

it("reports a line directly from a view, after looking and after acting", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { call, world, listen } = await start("square", true);
  const join = async () => (await call("play_join")).value;
  const speaker = await join();
  const looking = await join();
  const acting = await join();
  const personId = speaker.personaId;
  const view = async (token: string) =>
    (await call("play_view_perceptions", { token, after: 0 })).value.items.at(-1);
  await call("say", { token: speaker.token, text: "Before arrival." });
  const earlier = await view(looking.token);
  expect(earlier.speech.text).toBe("Before arrival.");
  const watching = await join();
  await call("whisper", { token: speaker.token, personId: looking.personaId, text: "Private." });
  const whisper = await view(looking.token);
  expect(whisper.speech.text).toBe("Private.");
  const gesture = await view(watching.token);
  expect(gesture).toMatchObject({ category: "gesture", personId, eventIds: whisper.eventIds });
  expect(gesture.text).toMatch(/ whispers to /);
  const [poll, push] = await Promise.all([
    listen("visitor.perception", { token: looking.token }, "poll"),
    listen("visitor.perception", { token: acting.token }, "push"),
  ]);
  const text = "Leave the square.";
  await call("say", { token: speaker.token, text });
  const token = watching.token;
  const heard = await view(token);
  expect(heard.speech.text).toBe(text);
  const eventId = heard.eventIds[0];
  expect(eventId).toEqual(expect.any(String));
  await Promise.all([poll(heard), push(heard)]);
  for (const citation of [
    { personId, eventId: earlier.eventIds[0] },
    { personId: acting.personaId, eventId },
  ]) {
    expect(await call("play_report", { token, requestId: "invalid", ...citation })).toMatchObject({
      error: true,
      value: {
        status: 403,
        error: "authorization_refused",
        reason: "This moment can't be used. You can report this person without it.",
      },
    });
  }
  const report = async (token: string, requestId: string, eventId: string) => {
    const answer = await call("play_report", { token, personId, eventId, requestId });
    expect.soft(answer.value, answer.text).toMatchObject({ received: true });
  };
  await report(token, "gesture", gesture.eventIds[0]);
  await report(token, "watched", eventId);
  expect((await call("play_look", { token })).value.speech).toMatchObject([{ text }]);
  const looked = await call("play_look", { token: looking.token });
  expect(looked.value.items.at(-1).eventIds).toEqual([eventId]);
  expect((await call("play_mute", { token: looking.token, personId })).value.muted).toMatchObject([
    { id: personId },
  ]);
  await report(looking.token, "looked", eventId);
  const acted = await call("say", { token: acting.token, text: "Why?" });
  expect(acted.value.outcome.status).toBe("committed");
  expect(acted.value.items.at(-1).eventIds).toEqual([eventId]);
  await report(acting.token, "acted", eventId);
  expect((await call("play_mute", { token, personId })).value.muted).toMatchObject([
    { id: personId },
  ]);
  await report(token, "watched", eventId);
  await call("say", { token: speaker.token, text: "After mute." });
  const hidden = await view(acting.token);
  expect(hidden.speech.text).toBe("After mute.");
  expect(JSON.stringify(await view(token))).not.toContain("After mute.");
  expect(
    await call("play_report", {
      token,
      personId,
      eventId: hidden.eventIds[0],
      requestId: "hidden",
    }),
  ).toMatchObject({
    error: true,
    value: {
      status: 403,
      reason: "This moment can't be used. You can report this person without it.",
    },
  });
  const owner = await member(world.origin, world.owner.credential);
  const inbox = await owner("moderation_reports", { version: 1, ...world.scope });
  expect(inbox.value.reports).toMatchObject([
    {
      text: gesture.text,
      evidence: { personId, moment: { category: "gesture", eventId: gesture.eventIds[0] } },
    },
    { text, evidence: { personId, moment: { eventId } } },
    { text, evidence: { personId } },
    { text, evidence: { personId } },
  ]);
  expect(JSON.stringify(inbox.value)).not.toContain("Private.");
});
