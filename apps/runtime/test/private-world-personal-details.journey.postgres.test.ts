// test-tier: 1
// test-seconds: 25
// test-claim: The same guest-enabled pack asks friends once, refuses strangers and never confirms passwords or IDs.
//   Moving into earshot or watching changes which words can go ahead during a judge outage. The next heard turn uses the session opened for moderation.
// test-reason: Admission, judge calls, signed tickets and committed speech cross the Worker and PostgreSQL.
import path from "node:path";
import { encodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { PERSON, privatePersona, startPrivateWorld } from "./private-world-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const phone = "Call me on 202-555-0100.";
const say = (town: NativeWorldOwner, scope: NativeWorldOwner["scope"], text: string) =>
  town.request("/v1/runtime/say", {
    version: 1,
    ...scope,
    actorId: "beacon.master",
    messageId: "hello",
    text,
  });

const shared = path.resolve(import.meta.dirname, "../../../examples/world-packs/shared-lighthouse");

function journey(name: string, run: (town: NativeWorldOwner) => Promise<void>, pack = shared) {
  it(name, async () => {
    if (!isNativeWorldOwnerChild()) {
      return runNativeWorldOwnerProcess(
        "apps/runtime/test/private-world-personal-details.journey.postgres.test.ts",
        pack,
        { testNamePattern: name },
      );
    }
    process.env.MODERATION_SHADOW_CONFIG = JSON.stringify({ modelAlias: "judge", model: "j/j" });
    await withNativeWorldOwner(run, {
      referenceModel: true,
      // Only the external judge is scripted. Match its answers to the actual text sent.
      modelTransport: async (request) => {
        const body = await request.text();
        if (body.includes("outage-example")) return new Response(null, { status: 503 });
        const { questions } = JSON.parse(body) as {
          questions: Record<string, { type: string; criteria?: object }>;
        };
        const hits = body.includes("555-0100")
          ? ["phone_number"]
          : body.includes("forbidden-example")
            ? ["password", "government_id"]
            : [];
        return Response.json({
          answers: Object.fromEntries(
            Object.entries(questions).map(([name, { type, criteria }]) => [
              name,
              type === "boolean"
                ? { type, probability: Number(hits.includes(name)) }
                : { type, choice: Object.keys(criteria ?? {})[0] },
            ]),
          ),
        });
      },
    });
  });
}

journey("confirms a detail once among invited players", async (town) => {
  const { scope, act } = await startPrivateWorld(town, true);
  await act("visitor.join", {}, PERSON);
  await act("visitor.join", {});
  expect(await say(town, scope, phone)).toMatchObject({
    status: 422,
    body: { outcome: "confirm", kinds: ["phone_number"] },
  });
  const { target, ...command } = advanceCommand(town.world, "friends-say", 0n, null);
  const { worldId, timelineId } = scope;
  const epoch = await town.sql(
    `SELECT DISTINCT routing_epoch FROM clockgrove.timeline_partitions WHERE world_id='${worldId}'`,
  );
  const body = JSON.stringify({
    schemaVersion: 1,
    ...scope,
    routingEpoch: epoch,
    authorityEpoch: epoch,
    command: encodeCanonicalNode({
      ...command,
      target: { ...target, worldId, timelineId, id: worldId },
      type: "visitor.say",
      payload: { schemaVersion: 1, text: phone },
    }),
  });
  const token = await town.token("local-reader-session");
  const origin = await town.origin();
  const send = (ticket?: string) =>
    town.fetch(
      new Request(new URL("/v1/runtime/commands", origin), {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          ...(ticket && { "X-Clockgrove-Personal-Details": ticket }),
        },
      }),
    );
  const held = await send();
  expect(held.status).toBe(422);
  const answer = (await held.json()) as { confirmation: string };
  expect(answer).toMatchObject({
    outcome: "confirm",
    kinds: ["phone_number"],
    confirmation: expect.any(String),
  });
  const receipt = () =>
    town.sql("SELECT status FROM clockgrove.command_receipts WHERE command_id='friends-say'");
  expect(await receipt()).toBe("");
  expect((await send(answer.confirmation)).status).toBe(200);
  expect(await receipt()).toBe("committed");
  expect(
    await town.sql(`SELECT payload->>'text' FROM clockgrove.events
    WHERE command_id='friends-say' AND event_type='VisitorSpeech'`),
  ).toBe(phone);
});

journey("refuses passwords and government IDs even among friends", async (town) => {
  const { scope } = await startPrivateWorld(town, true);
  expect(await say(town, scope, "forbidden-example")).toMatchObject({
    status: 422,
    body: { outcome: "refused", kinds: ["password", "government_id"] },
  });
});

journey("keeps strangers from receiving personal details", async (town) => {
  await startPrivateWorld(town);
  const started = await town.request("/v1/runtime/private-worlds/start", {
    version: 1,
    ...town.scope,
    key: "open",
    entry: "anyone",
  });
  expect(started.status).toBe(200);
  const { world } = started.body as { world: NativeWorldOwner["scope"] };
  for (const scope of [town.scope, world]) {
    const answer = await say(town, scope, phone);
    expect(answer).toMatchObject({
      status: 422,
      body: { outcome: "refused", kinds: ["phone_number"] },
    });
    expect(answer.body).not.toHaveProperty("confirmation");
  }
});

journey(
  "keeps a town open even without shared guests",
  async (town) => {
    await town.sql(`UPDATE clockgrove.world_memberships SET grants = grants || ARRAY['runtime:world-observe']
      WHERE principal_id = 'principal-runtime'`);
    const answer = await say(town, town.scope, phone);
    expect(answer).toMatchObject({
      status: 422,
      body: { outcome: "refused", kinds: ["phone_number"] },
    });
    expect(answer.body).not.toHaveProperty("confirmation");
  },
  "fixture+visitors",
);

journey("checks the locked audience before speaking or dropping unjudged words", async (town) => {
  const { scope, act, post, enter } = await startPrivateWorld(town);
  await act("visitor.join", {}, PERSON);
  const invite = async (kind: string) => {
    const { body } = await post("private-worlds/invite", { kind }, PERSON);
    expect(await enter({ invitation: (body as { invitation: string }).invitation })).toMatchObject({
      status: 200,
      body: { as: kind },
    });
  };
  const atEntry = (text = "outage-example") =>
    post("guests/talk", { actorId: "beacon.master", messageId: crypto.randomUUID(), text }, PERSON);
  // The town owner oversees this world before being invited. An ordinary
  // observe-only membership also sees the public scene without joining.
  const owner = `world_id='${scope.worldId}' AND principal_id='principal-runtime'`;
  const held = { status: 503, body: { error: "personal-details-unavailable" } };
  expect(await atEntry()).toMatchObject(held);
  await town.sql(`UPDATE clockgrove.world_memberships SET roles='{member}' WHERE ${owner}`);
  expect(await atEntry()).toMatchObject(held);
  expect(await atEntry(phone)).toMatchObject({ status: 422, body: { outcome: "confirm" } });
  await town.sql(
    `UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-observe') WHERE ${owner}`,
  );
  expect(await atEntry()).toMatchObject({
    status: 200,
    body: { said: null, reply: { text: "I can't talk just now." } },
  });
  const sessions = () =>
    town.sql(
      `SELECT state,message_count FROM clockgrove.conversation_sessions WHERE world_id='${scope.worldId}' AND actor_id='beacon.master'`,
    );
  expect(await sessions()).toBe("active|0");
  expect(await atEntry("Good morning.")).toMatchObject({ status: 200 });
  expect(await sessions()).toBe("active|2");
  await town.sql(
    `UPDATE clockgrove.world_memberships SET roles='{world-overseer}', grants=array_append(grants,'runtime:world-observe') WHERE ${owner}`,
  );
  await invite("watch");
  expect(await atEntry()).toMatchObject({
    status: 503,
    body: { error: "personal-details-unavailable" },
  });
  await invite("play");
  await act("visitor.join", {});
  expect(await atEntry()).toMatchObject({
    status: 503,
    body: { error: "personal-details-unavailable" },
  });
  expect(
    await town.sql(
      "SELECT count(*) FROM clockgrove.events WHERE payload->>'text'='outage-example'",
    ),
  ).toBe("0");

  await act("visitor.move", { exit: "north" });
  const epoch = await town.sql(
    `SELECT DISTINCT routing_epoch FROM clockgrove.timeline_partitions WHERE world_id='${scope.worldId}'`,
  );
  const speak = async (whisper = false) => {
    const command = advanceCommand(town.world, crypto.randomUUID(), 0n, null);
    const { worldId, timelineId } = scope;
    return town.submit(
      {
        ...command,
        target: { ...command.target, worldId, timelineId, id: worldId } as typeof command.target,
        type: whisper ? "visitor.whisper" : "visitor.say",
        payload: {
          schemaVersion: 1,
          text: phone,
          ...(whisper && {
            recipient: {
              kind: "persona",
              personaId: await privatePersona(town, scope.worldId, PERSON),
            },
          }),
        },
      },
      { ...scope, routingEpoch: epoch, authorityEpoch: epoch },
    );
  };
  expect((await speak()).status).toBe(200);
  expect((await speak(true)).status).toBe(409);
  await act("visitor.move", { exit: "north" }, PERSON);
  expect(await speak(true)).toMatchObject({ status: 422, body: { outcome: "confirm" } });
  expect(await speak()).toMatchObject({ status: 422, body: { outcome: "confirm" } });
  expect(
    await town.sql(`SELECT count(*) FROM clockgrove.events WHERE payload->>'text'='${phone}'`),
  ).toBe("1");
});
