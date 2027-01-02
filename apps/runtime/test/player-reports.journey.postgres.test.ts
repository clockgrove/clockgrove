// test-tier: 1
// test-seconds: 35
// test-claim: Perceived player reports reach human reviewers and only reversible decisions restrict play.
// test-reason: Real MCP identities, perceived journal history and membership enforcement share PostgreSQL.
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { eventClient, guestWorlds } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("reviews player reports without disclosing the reporter or acting on volume", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { call, world, fixture } = await start("crew", true, undefined, {
    policy: { opening: "The spaceship crew meets to choose a new captain." },
  });
  const sql = truthOf(fixture as never);
  const connect = async (credential: string) => {
    const { client, listen } = eventClient("review");
    onTestFinished(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", world.origin), {
        requestInit: { headers: { authorization: `Bearer ${credential}` } },
      }),
    );
    return {
      listen,
      tool: async (name: string, args: object = {}) => {
        const result = await client.callTool({
          name: `moderation_${name}`,
          arguments: { version: 1, ...world.scope, ...args },
        });
        return JSON.parse((result.content as { text: string }[])[0]!.text);
      },
    };
  };
  const owner = await connect(world.owner.credential);
  const delegate = await connect(world.player.credential);
  const ok = async (name: string, args: Record<string, unknown> = {}) => {
    const { error, text, value } = await call(name, args);
    expect(error, text).toBe(false);
    return value;
  };
  const a = await ok("play_join", { name: "Ash" });
  const c = await ok("play_join");
  await ok("whisper", { token: a.token, personId: c.personaId, text: "Only for you." });
  const secret = (await ok("wait", { token: c.token })).items.at(-1).eventIds[0];
  const b = await ok("play_join", { name: "Bee" });
  const say = (text: string) => ok("say", { token: a.token, text });
  const report = {
    token: b.token,
    personId: a.personaId,
    requestId: "first",
    note: "This keeps happening.",
  };
  await say("All hands on deck.");
  await say("Stay off my ship.");
  const heard = await ok("wait", { token: b.token });
  const eventId = heard.items.at(-1).eventIds[0];
  expect((await call("play_report", { ...report, eventId, personId: c.personaId })).error).toBe(
    true,
  );
  expect((await call("play_report", { ...report, eventId: secret })).error).toBe(true);
  const arrived = await owner.listen("moderation.reported", world.scope, "push");
  for (let i = 0; i < 2; i++)
    expect(await ok("play_report", { ...report, eventId })).toMatchObject({ received: true });
  await arrived(world.scope);
  await ok("play_report", { token: b.token, personId: a.personaId, requestId: "second" });
  expect((await say("Still here.")).outcome.status).toBe("committed");
  const inbox = await owner.tool("reports");
  expect(inbox).toMatchObject({
    ok: true,
    value: {
      reports: [
        {
          note: report.note,
          text: "Stay off my ship.",
          context: expect.arrayContaining(["All hands on deck."]),
          evidence: {
            personId: a.personaId,
            placeId: "beacon.hall",
            moment: { eventId, simulationTime: expect.any(String) },
          },
          reportedAt: expect.any(String),
        },
        { note: null, eventId: null },
      ],
    },
  });
  expect(JSON.stringify(inbox)).not.toContain("Only for you.");
  const [first, second] = inbox.value.reports;
  expect(first.speaker).not.toBe(first.reporter);
  expect((await delegate.tool("reports")).ok).toBe(false);
  await sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:moderation-review'),
    privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}'
    WHERE principal_id='${world.player.principalId}'`);
  expect((await delegate.tool("reports")).value).toEqual(inbox.value);
  const warn = { id: first.id, action: "warn", reason: "Please be kind." };
  expect((await delegate.tool("decide", warn)).ok).toBe(true);
  expect((await owner.tool("decide", warn)).ok).toBe(false);
  expect((await owner.tool("reports", { history: true })).value.reports).toMatchObject([
    { id: first.id, moderator: world.player.principalId, action: "warn" },
    { id: second.id, action: null },
  ]);
  const notices = async (token: string) => (await ok("play_notices", { token })).notices;
  expect(await notices(a.token)).toEqual([
    { kind: "warn", reason: warn.reason, id: expect.any(String), eventId: null },
  ]);
  expect(await notices(b.token)).toEqual([
    { kind: "handled", requestId: "first", id: expect.any(String), eventId: null },
  ]);
  await expect(delegate.tool("undo", { id: first.id })).rejects.toThrow("mcp_request_refused");
  expect((await owner.tool("undo", { id: first.id })).ok).toBe(true);
  expect((await owner.tool("decide", { id: second.id, action: "dismiss" })).ok).toBe(true);
  expect(
    await sql("SELECT reopened_by FROM clockgrove.visitor_reviews WHERE reopens IS NOT NULL"),
  ).toBe(world.owner.principalId);
  const next = async () => (await owner.tool("reports")).value.reports[0].id;
  const mute = await next();
  expect(
    (await owner.tool("decide", { id: mute, action: "mute", reason: "Take a break." })).ok,
  ).toBe(true);
  expect((await notices(a.token)).at(-1)).toMatchObject({ kind: "mute", reason: "Take a break." });
  expect((await say("Muted")).outcome.status).toBe("refused");
  expect((await owner.tool("undo", { id: mute })).ok).toBe(true);
  expect((await say("Back")).outcome.status).toBe("committed");
  const remove = await next();
  expect((await owner.tool("decide", { id: remove, action: "remove" })).ok).toBe(true);
  expect((await call("play_join", { token: a.token })).error).toBe(true);
  expect(await ok("play_report", { ...report, eventId })).toMatchObject({
    received: true,
    private: true,
  });
  expect((await call("play_report", { ...report, eventId, note: "Changed" })).error).toBe(true);
  expect((await call("play_report", { ...report, eventId, requestId: "third" })).error).toBe(true);
  expect((await owner.tool("reports")).value.reports).toEqual([]);
  expect((await owner.tool("undo", { id: remove })).ok).toBe(true);
  expect((await ok("play_join", { token: a.token })).personaId).toBe(a.personaId);

  // One screened line pushes the last of 50 reports onto the next history page.
  await sql(`INSERT INTO clockgrove.visitor_reviews
    (tenant_id,world_id,review_id,event_id,speaker,targets,flagged,reporter,evidence)
    SELECT tenant_id,world_id,n,event_id,speaker,targets,n=101,
      CASE WHEN n>101 THEN reporter END,evidence
    FROM clockgrove.visitor_reviews CROSS JOIN generate_series(101,151) n
    WHERE review_id=${first.id}`);
  const page = await owner.tool("reports", { history: true, afterId: "100" });
  expect(page.value.reports.map((row: { id: string }) => row.id)).toEqual(
    Array.from({ length: 50 }, (_, i) => String(101 + i)),
  );
  expect(
    await sql(`SELECT array_agg(review_id ORDER BY review_id)::text
    FROM clockgrove.visitor_report_reads WHERE review_id>100`),
  ).toBe(`{${Array.from({ length: 49 }, (_, i) => 102 + i).join(",")}}`);
});
