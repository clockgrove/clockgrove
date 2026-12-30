// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4.8
// test-claim: A shared guest's attempt commits the referee's mark or no-effect ruling and is
//   refused when the referee is over budget, unavailable or returns an invalid target.
//   Owner inspection keeps speech and attempts private. Erasing one receipt forgets only its words.
import { decodeCanonicalNode } from "@clockgrove/application";
import { expect, it } from "vitest";
import { adminSql } from "./admin-sql.js";
import { gold, guestWorlds, mark, poster, scratch } from "./guest-shared-world.js";

it("gives a guest's shared_attempt the referee's refusal, no effect or mark as its outcome", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call, fixture, world } = await start("open", true);
  const a = (await call("shared_join")).value;

  const budget = await call("shared_attempt", { token: a.token, text: "Try again." });
  expect(budget.structured).toMatchObject({
    outcome: {
      status: "refused",
      code: "referee-budget",
      reason:
        "This world has spent what it allows for free-form words for now. Named actions still work; try one of the actions look lists.",
    },
  });
  const missing = await call("shared_attempt", { token: a.token, text: "Make it disappear." });
  expect(missing.structured).toMatchObject({
    outcome: {
      status: "refused",
      code: "unavailable",
      reason:
        "That couldn't be worked out just now. Try again, or try one of the actions look lists.",
    },
  });
  const invalid = await call("shared_attempt", { token: a.token, text: "Mark the moon." });
  expect(invalid.structured).toMatchObject({
    outcome: {
      status: "refused",
      code: "invalid_output",
      reason:
        "That couldn't be worked out just now. Try again, or try one of the actions look lists.",
    },
  });
  expect(invalid.structured).not.toHaveProperty("outcome.ruling");
  const none = await call("shared_attempt", { token: a.token, text: gold });
  expect(none.structured).toMatchObject({
    outcome: {
      status: "refused",
      code: "no-effect",
      reason: expect.stringMatching(/^Nothing you can do here matches that\. You could .+\.$/u),
    },
  });
  const shared = await call("shared_attempt", { token: a.token, text: scratch });
  expect(shared.structured).toMatchObject({
    outcome: {
      status: "committed",
      ruling: { ...mark, targetId: "beacon.desk", toolId: "beacon.hammer" },
    },
  });
  const history = await call("play_why", { token: a.token, thing: "beacon.desk" });
  expect(history.value.changes).toMatchObject([
    { how: "try", target: "beacon.desk", tool: "beacon.hammer", to: "marked" },
  ]);
  const attempt = await call("play_act", { token: a.token, words: gold });
  expect(attempt.value.outcome.code).toBe("no-effect");
  const sql = (query: string) => adminSql(fixture!.environment, query);
  const latest = async () => (await call("play_recap", { token: a.token })).value.attempts.at(-1);
  expect((await latest()).words).toBe(gold);
  const spoken = "The lantern has a secret.";
  expect((await call("shared_say", { token: a.token, text: spoken })).value.outcome).toMatchObject({
    status: "committed",
    text: `You said: ${spoken}`,
  });
  await sql(`UPDATE clockgrove.world_memberships SET privacy_ceiling =
    '{"version":1,"allowedCategories":["public_scene","operator_evidence","private_cognition"]}'
    WHERE principal_id='${world.owner.principalId}'`);
  const inspect = async (route: string, entry: object) => {
    const reply = await poster(world.origin)(
      `/v1/runtime/${route}`,
      { schemaVersion: 1, ...world.scope, ...entry },
      world.owner.credential,
    );
    expect(reply.status).toBe(200);
    const body = await reply.json();
    for (const words of [spoken, scratch, gold]) expect(JSON.stringify(body)).not.toContain(words);
    return body;
  };
  const journal = (await inspect("journal", {})) as {
    events: { eventId: string; type: string }[];
  };
  const speech = journal.events.find((event) => event.type === "VisitorSpeech");
  expect(speech).toBeDefined();
  expect(
    decodeCanonicalNode(await inspect("causal-chain", { eventId: speech!.eventId })),
  ).toMatchObject({
    event: { payload: { kind: "say" } },
  });
  const commandId = attempt.value.refusalId;
  expect(decodeCanonicalNode(await inspect("causal-chain", { commandId }))).toMatchObject({
    receipt: { commandId },
    decision: { inputs: { callerKind: "person" } },
  });
  expect(
    await sql(
      `DELETE FROM clockgrove.player_history WHERE act_id='${attempt.value.refusalId}' AND summary->>'kind'='attempt'`,
    ),
  ).toBe("DELETE 1");
  expect((await latest()).words).toBeNull();
  // The earlier attempt with identical wording still belongs to its own decision.
  expect(
    await sql(
      `SELECT count(*) FROM clockgrove.player_attempt_words WHERE words='${gold}' AND command_id <> '${attempt.value.refusalId}'`,
    ),
  ).toBe("1");
  expect(
    await sql(
      `SELECT count(*) FROM clockgrove.player_attempt_words WHERE command_id='${attempt.value.refusalId}'`,
    ),
  ).toBe("0");
  expect(
    await sql(`SELECT count(*) FROM clockgrove.command_receipts r
    JOIN clockgrove.authority_decisions d USING (tenant_id,command_id)
    WHERE concat(convert_from(r.command_bytes,'UTF8'),r::text,d::text) LIKE '%${gold}%'`),
  ).toBe("0");
});
