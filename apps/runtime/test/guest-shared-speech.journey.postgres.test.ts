// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 9.6
// test-claim: Shared guests see each other in the hall, say, whisper privately and emote heard once
//   by poll, push and bystander feeds, only the whisper marked private to its listener, are
//   refused by the runtime's own limits and as another token, and a signed member hears them on
//   its own feed
import { encodeCanonicalNode } from "@clockgrove/contracts";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EVENTS_POLL_METHOD } from "@modelcontextprotocol/client/ext/events";
import { expect, it } from "vitest";
import {
  eventClient,
  guestScope,
  guestWorlds,
  line,
  poster,
  visitor,
} from "./guest-shared-world.js";

it("lets guests in a shared world say, whisper and emote to each other within the runtime's limits, heard by subscribers too", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const open = await start("open", true);
  const { call, world } = open;
  const post = poster(world.origin);
  const a = (await call("play_join")).value;
  const b = (await call("play_join")).value;
  const c = (await call("play_join")).value;

  const [
    {
      value: { look: hall, may },
    },
    { value: otherHall },
    poll,
    stream,
    bystanderSpeech,
  ] = await Promise.all([
    call("play_look", { token: a.token }),
    call("scene", { token: b.token }),
    open.listen("visitor.speech", { token: b.token }, "poll"),
    open.listen("visitor.speech", { token: b.token }, "push"),
    open.listen("visitor.speech", { token: c.token }, "poll"),
  ]);
  expect(hall).toMatchObject({
    place: { id: "beacon.hall", name: "Lighthouse hall" },
    exits: expect.arrayContaining([{ id: "north" }]),
  });
  expect(hall.people.map(({ id }: { id: string }) => id).sort()).toEqual(
    [b.personaId, c.personaId].sort(),
  );
  expect([...may.act, ...(may.inputs ?? [])]).toEqual(
    expect.arrayContaining([
      { kind: "go", exit: "north" },
      { kind: "say" },
      { kind: "attempt" },
      { kind: "emote" },
      { kind: "whisper", personId: b.personaId },
      { kind: "wait" },
    ]),
  );
  // The oil store's door is in sight, but its entry policy refuses visitors: no go is offered.
  expect(hall.exits).toContainEqual({ id: "east" });
  expect([...may.act, ...(may.inputs ?? [])]).not.toContainEqual({ kind: "go", exit: "east" });
  expect(otherHall.people).toContainEqual(visitor(a.personaId));

  const said = await call("say", { token: a.token, text: "Hello there." });
  expect(said.value.outcome).toMatchObject({
    status: "committed",
    placeId: "beacon.hall",
    text: "You said: Hello there.",
  });
  // The speaker's own words are its outcome, not something it perceived.
  expect(said.value.perceived).not.toContain(`${a.personaId} said: Hello there.`);
  const aloud = { kind: "say", speakerId: a.personaId, text: "Hello there." };
  const [heard] = await Promise.all([
    call("wait", { token: b.token }),
    poll(aloud, false),
    stream(aloud, false),
    bystanderSpeech(aloud, false),
  ]);
  expect(said.value.speech).toEqual([]);
  const hello = line(a.personaId, "Hello there.");
  expect(heard.value.speech).toEqual([hello]);
  // Everyone here could hear it, so nothing of it is marked private.
  expect(heard.value.items).toEqual([
    { category: "say", speech: hello, eventIds: [expect.any(String)] },
  ]);
  expect(JSON.stringify(heard.value.perceived)).not.toContain("Hello there.");
  // Read once: the next call reports only what happened since.
  expect((await call("wait", { token: b.token })).value).toMatchObject({
    perceived: [],
    speech: [],
  });

  const whisper = await call("whisper", {
    token: a.token,
    personId: b.personaId,
    text: "Psst.",
  });
  const listener = hall.people.find(({ id }: { id: string }) => id === b.personaId);
  expect(whisper.value.outcome.text).toBe(`You whispered to ${listener.name}: Psst.`);
  expect(whisper.value.outcome.text).not.toContain(b.personaId);
  const whispered = { ...line(a.personaId, "Psst.", "whisper"), private: true };
  const secret = { kind: "whisper", speakerId: a.personaId, text: "Psst.", private: true };
  const [recipient, bystander] = await Promise.all([
    call("wait", { token: b.token }),
    call("wait", { token: c.token }),
    poll(secret),
    stream(secret),
  ]);
  expect(recipient.value.speech).toEqual([whispered]);
  expect(recipient.value.items).toEqual([
    { category: "whisper", private: true, speech: whispered, eventIds: [expect.any(String)] },
  ]);
  expect(bystander.value.speech).toEqual([hello]);
  expect(JSON.stringify(bystander.value)).not.toContain("Psst.");

  const emote = await call("emote", { token: a.token, text: "waves" });
  expect(emote.value.outcome).toMatchObject({ status: "committed", text: "You emoted: waves" });
  const seen = line(a.personaId, "waves", "emote");
  const [looked, waited] = await Promise.all([
    call("scene", { token: b.token }),
    call("wait", { token: c.token }),
    // The bystander's next event must skip the whisper.
    bystanderSpeech({ kind: "emote", speakerId: a.personaId, text: "waves" }, false),
  ]);
  expect(looked.value.speech).toEqual([seen]);
  expect(waited.value.speech).toEqual([seen]);

  const checkLimits = async () => {
    // The runtime's own limits and ids: 512 characters of speech, people only by a listed id.
    const long = await call("say", { token: a.token, text: "x".repeat(513) });
    expect(long.value.outcome.status).toBe("refused");
    const stranger = await call("whisper", {
      token: a.token,
      personId: "persona-nobody",
      text: "Hi.",
    });
    expect(stranger).toMatchObject({ error: true, value: { error: "unknown-id" } });
  };
  // A token acts only as its own guest; another string is no one.
  const [forged] = await Promise.all([
    call("say", { token: `${b.token}x`, text: "As someone." }),
    checkLimits(),
    call("say", { token: b.token, text: "From B." }),
  ]);
  expect(forged.error).toBe(true);
  const [fromB] = await Promise.all([
    call("wait", { token: a.token }),
    bystanderSpeech({ kind: "say", speakerId: b.personaId, text: "From B." }),
  ]);
  expect(fromB.value.speech).toEqual([line(b.personaId, "From B.")]);

  // A signed member hears the shared space's speech on its own feed.
  const scope = await guestScope(world.origin, a.token);
  const { tenantId, worldId, timelineId } = scope;
  const signed = eventClient("signed");
  const credential = world.owner.credential;
  let pollResponse: unknown;
  await signed.client.connect(
    new StreamableHTTPClientTransport(new URL(world.mcpUrl), {
      authProvider: { token: async () => credential },
      fetch: async (url, init) => {
        const request = new Request(url, init);
        const response = await fetch(request);
        if (request.headers.get("mcp-method") === EVENTS_POLL_METHOD) {
          pollResponse = await response.clone().json();
        }
        return response;
      },
    }),
  );
  try {
    const speech = (await signed.feed.list()).events.find(({ name }) => name === "visitor.speech");
    expect(speech?.delivery.toSorted()).toEqual(["poll", "push", "webhook"]);
    const member = (
      (await (
        await post(
          "/v1/runtime/visitors/state",
          { remember: false, version: 1, ...scope },
          credential,
        )
      ).json()) as { command: Record<string, string> }
    ).command;
    const joinId = crypto.randomUUID();
    const joined = await post(
      "/v1/runtime/commands",
      {
        schemaVersion: 1,
        ...scope,
        routingEpoch: member.routingEpoch,
        authorityEpoch: member.authorityEpoch,
        command: encodeCanonicalNode({
          schemaVersion: 1,
          commandId: joinId,
          type: "visitor.join",
          target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
          expected: {},
          issuedAt: new Date().toISOString(),
          context: { version: 1, correlationId: `correlation-${joinId}`, requestId: joinId },
          attribution: {
            worldMembershipId: member.worldMembershipId,
            personaId: member.personaId,
            effectiveActorId: member.personaId,
            causalRootActionId: `action-${joinId}`,
          },
          payload: { schemaVersion: 1 },
        }),
      },
      credential,
    );
    expect(joined.status).toBe(200);
    const [memberPoll, memberStream] = await Promise.all([
      signed.listen("visitor.speech", scope, "poll"),
      signed.listen("visitor.speech", scope, "push"),
    ]);
    expect(pollResponse).toMatchObject({ result: { nextPollMs: 1000 } });
    await call("say", { token: b.token, text: "Welcome." });
    const greeting = { kind: "say", speakerId: b.personaId, text: "Welcome." };
    await Promise.all([memberPoll(greeting), memberStream(greeting)]);
  } finally {
    await signed.client.close();
  }
});
