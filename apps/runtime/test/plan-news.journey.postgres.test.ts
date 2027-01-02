// test-tier: 1
// test-seconds: 35
// test-claim: With models off, a guest can report a plan, undo it, hear it as hearsay and learn of its cancellation. A second report brings the pilot to the gallery through the keeper.
// test-reason: Guest talk uses the worker, private PostgreSQL memories and the living world's undo log.
import { expect, it } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestWorlds } from "./guest-shared-world.js";
import { keeper } from "./living-play.js";

it("answers only from the resident's surviving reports", async (ctx) => {
  const { call, fixture } = await (await guestWorlds(ctx.onTestFinished))(
    "plans",
    true,
    undefined,
    {
      modelsOff: true,
      steadyWeather: true,
      time: "play",
      tellDeeds: true,
      policy: {
        livingOnly: true,
        carrying: true,
        actLengths: { move: 40000 },
        residentRounds: [
          {
            actorId: "beacon.pilot",
            startSpaceId: "beacon.gallery",
            intervalMs: 110000,
            attendAtConfidence: 1500,
            steps: [{ kind: "go", exit: "south" }, { kind: "inspect" }],
          },
        ],
      },
    },
  );
  const run = async (name: string, args: Record<string, unknown>) => {
    const result = await call(name, args);
    expect(result.error, result.text).toBe(false);
    return result.value;
  };
  const { token } = await run("play_start", { entry: "one", time: "play" });
  const act = async (action: object) => {
    const { outcome } = await run("play_act", { token, action });
    expect(outcome).toMatchObject({ status: "committed" });
    return outcome.reply?.text;
  };
  const report = async (status: string) => {
    await act({ kind: "say", text: status + ": Ada | market | beacon.gallery | 6000000" });
    await expect
      .poll(() =>
        adminSql(
          fixture!.environment,
          "SELECT payload->'plan'->>'status' FROM clockgrove.actor_beliefs WHERE payload ? 'plan'",
        ),
      )
      .toBe(status === "Plan" ? "planned" : "cancelled");
  };
  const ask = (text = "What is coming up?") => act({ kind: "talk", personId: keeper, text });
  await report("Plan");
  expect((await run("play_undo", { token })).outcome).toMatchObject({ status: "committed" });
  expect(await ask()).toBe("I don't know.");
  await report("Plan");
  expect(await ask()).toBe("Ada planned market at Chart gallery for 6000000 ms.");
  expect(await ask("How do you know?")).toBe(
    "Ada planned market at Chart gallery for 6000000 ms: Someone told me.",
  );
  await report("Cancelled");
  expect(await ask()).toBe("I don't know.");
  expect(await ask("How did market go?")).toBe(
    "Ada's market at Chart gallery for 6000000 ms was cancelled.",
  );

  // The pilot is still in the gallery while Ada speaks in the hall.
  await act({ kind: "say", text: "Plan: Hermit | beacon lighting | beacon.gallery | 230000" });
  const news = () =>
    adminSql(
      fixture!.environment,
      "SELECT actor_id,confidence,payload#>>'{plan,tellerId}' FROM clockgrove.actor_beliefs WHERE payload#>>'{plan,who}'='Hermit' ORDER BY actor_id",
    );
  await expect.poll(news).toMatch(/^beacon\.master\|3750\|[^\n]+$/u);
  await act({ kind: "go", exit: "north" });
  await act({ kind: "go", exit: "south" });
  await act({ kind: "say", text: "Hello." });
  // Half of what the keeper believes, or 51% once a round has brought the pilot past the keeper.
  await expect.poll(news).toMatch(/^beacon\.pilot\|(?:1875|1912)\|beacon\.master$/mu);
  const arrive = async () => {
    const arrival = await run("play_act", { token, action: { kind: "go", exit: "north" } });
    expect(arrival.outcome.status).toBe("committed");
    expect(arrival.look.residents).toContainEqual(expect.objectContaining({ id: "beacon.pilot" }));
  };
  await arrive();
  expect((await run("play_undo", { token })).outcome.status).toBe("committed");
  await arrive();
  await act({ kind: "go", exit: "south" });
  expect(await ask("How did beacon lighting go?")).toBe(
    "Hermit planned beacon lighting at Chart gallery for 230000 ms. I don't know how it went.",
  );
});
