// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 7.4
// test-claim: A shared guest rejoining after 76 background moves, words and joins gets each as an
//   item citing its journal event, opens whisper words only for their recipient, and each guest's acts are
//   attributed to it
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { decodeWorldPerceptions } from "../../../packages/client/src/index.js";
import { GUEST_JOIN_ROUTE, GUEST_PATH } from "../src/guest-shared.js";
import { guestBackground } from "./guest-background.js";
import { guestScope, guestWorlds, line, poster } from "./guest-shared-world.js";

const citation = (id: string) => "perceived:" + createHash("sha256").update(id).digest("hex");

it("gives a rejoining guest every item it missed, opens only those it may see and attributes each act", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const launch = await guestWorlds(onTestFinished);
  const open = await launch("open", true);
  const { call, world } = open;
  const post = poster(world.origin);
  const a = (await call("shared_join")).value;
  const b = (await call("shared_join")).value;
  const c = (await call("shared_join")).value;
  // Both guests act before the background traffic, and c reads their words, so its rejoin starts
  // with the traffic.
  await call("shared_say", { token: a.token, text: "Hello there." });
  await call("shared_say", { token: b.token, text: "From B." });
  await call("shared_wait", { token: c.token });

  const scope = await guestScope(world.origin, a.token);
  const context = (await (
    await post("/v1/runtime/visitors/context", { version: 1, ...scope }, a.token)
  ).json()) as Record<string, string>;
  const mover = a;
  const speaker = b;
  const away = c;
  const sendVisitorAction = guestBackground(open.fixture!, world.origin, scope);
  const move = await sendVisitorAction(mover.token, context);
  const speakerContext = await post(
    "/v1/runtime/visitors/context",
    { version: 1, ...scope },
    speaker.token,
  );
  const say = await sendVisitorAction(
    speaker.token,
    (await speakerContext.json()) as Record<string, string>,
  );
  let firstMove: string | undefined;
  const guest = (personaId: string) =>
    `Guest ${personaId.slice("persona-guest-".length, "persona-guest-".length + 6)}`;
  const expected: (
    | { category: string; text: string; personId: string; placeId: string }
    | { category: string; private?: true; speech: ReturnType<typeof line> & { private?: true } }
  )[] = [];
  for (let step = 0; step < 40; step++) {
    const north = step % 2 === 0;
    const id = await move({ kind: "move", exit: north ? "north" : "south" });
    firstMove ??= id;
    expected.push({
      category: "movement",
      text: `${guest(mover.personaId)} ${north ? "left" : "moved into"} Lighthouse hall.`,
      personId: mover.personaId,
      placeId: "beacon.hall",
    });
  }
  const whisperText = "Meet me at the jetty at dusk";
  // Each background command owns the shared connection for its whole transaction.
  const lines = new Map<string, string>();
  for (let line = 0; line < 30; line++) {
    if (line === 15) {
      await say({
        kind: "whisper",
        recipient: { kind: "persona", personaId: away.personaId },
        text: whisperText,
      });
    }
    const text = `Nearby ${line}`;
    lines.set(await say({ kind: "say", text }), text);
  }
  const newcomers = new Set<string>();
  for (let i = 0; i < 5; i++) {
    const minted = await fetch(world.origin + GUEST_PATH, { method: "POST" });
    const { token } = (await minted.json()) as { token: string };
    const admission = await post(GUEST_JOIN_ROUTE, scope, token);
    if (!admission.ok) throw new Error("Guest admission failed");
    const { personaId } = (await admission.json()) as { personaId: string };
    const joinWorld = await sendVisitorAction(token);
    await joinWorld({ kind: "join" });
    newcomers.add(personaId);
  }
  const returned = (await call("shared_join", { token: away.token })).value;
  type JournalEvent = {
    type: string;
    effectiveActorId: string;
    eventId: string;
    partitionSequence: string;
    commandId: string;
  };
  const events: JournalEvent[] = [];
  for (let before: string | null | undefined; before !== null; ) {
    const response = await fetch(`${world.origin}/v1/runtime/journal`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${world.owner.credential}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        schemaVersion: 1,
        ...world.scope,
        ...(before !== undefined && { beforeSequence: before }),
      }),
    });
    expect(response.status).toBe(200);
    const page = (await response.json()) as {
      events: JournalEvent[];
      beforeSequence: string | null;
    };
    events.push(...page.events);
    before = page.beforeSequence;
  }
  events.sort((a, b) => Number(a.partitionSequence) - Number(b.partitionSequence));
  const start = events.findIndex((event) => event.commandId === firstMove);
  expect(start).toBeGreaterThan(0);
  const sources = events
    .slice(start)
    .filter(
      ({ type, effectiveActorId: actor }) =>
        (type === "VisitorTransition" && (actor === mover.personaId || newcomers.has(actor))) ||
        (type === "VisitorSpeech" && actor === speaker.personaId),
    );
  expect(sources).toHaveLength(76);
  // Speech shares a revision. Match every submitted line to its command
  // in journal order, independently of the guest feed.
  expect(lines.size).toBe(30);
  for (let index = 0; index < 30; index++) {
    if (index === 15)
      expected.push({
        category: "whisper",
        private: true,
        speech: { ...line(speaker.personaId, whisperText, "whisper"), private: true },
      });
    const id = sources[expected.length]!.commandId;
    const text = lines.get(id);
    expect(lines.delete(id)).toBe(true);
    expected.push({ category: "say", speech: line(speaker.personaId, text!) });
  }
  for (const personaId of newcomers)
    expected.push({
      category: "join",
      text: `${guest(personaId)} joined Lighthouse hall.`,
      personId: personaId,
      placeId: "beacon.hall",
    });
  expect(returned.items).toEqual(
    expected.map((item, index) => ({ ...item, eventIds: [citation(sources[index]!.eventId)] })),
  );
  // The client SDK reads them for a radio play of the turn.
  expect(decodeWorldPerceptions(returned)).toEqual(
    returned.items.map(
      ({ personId: _person, placeId: _place, ...item }: Record<string, unknown>) => item,
    ),
  );
  const index = expected.findIndex((item) => item.category === "whisper");
  const eventId = citation(sources[index]!.eventId);
  const openItem = async (token: string) =>
    (await call("shared_open", { token, eventIds: [eventId] })).value.events;
  await say({ kind: "say", text: "Still unread" });
  const [opened] = await Promise.all([
    openItem(away.token),
    call("shared_wait", { token: mover.token }),
  ]);
  expect(opened).toEqual([
    {
      ...expected[index],
      eventId,
      why: { reasonCode: "direct-target", modality: "sound", causes: [] },
    },
  ]);
  const [glimpse, unread] = await Promise.all([
    openItem(mover.token),
    call("shared_wait", { token: away.token }),
  ]);
  expect(glimpse).toEqual([
    {
      category: "gesture",
      eventId,
      placeId: "beacon.hall",
      personId: speaker.personaId,
      text: `${guest(speaker.personaId)} whispers to ${guest(away.personaId)}.`,
      why: { reasonCode: "space-contents", modality: "sight", causes: [] },
    },
  ]);
  expect(unread.value.speech).toEqual([line(speaker.personaId, "Still unread")]);
  // Check attribution independently of the background traffic.
  const acts = (persona: string) =>
    events
      .slice(0, start)
      .filter(({ effectiveActorId }) => effectiveActorId === persona)
      .map(({ type }) => type);
  expect(acts(a.personaId)).toEqual(expect.arrayContaining(["VisitorTransition", "VisitorSpeech"]));
  expect(acts(b.personaId)).toEqual(expect.arrayContaining(["VisitorTransition", "VisitorSpeech"]));
});
