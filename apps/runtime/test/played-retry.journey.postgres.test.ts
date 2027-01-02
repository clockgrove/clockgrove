// test-tier: 1
// test-seconds: 36
// test-claim: A pending typed wait survives a failed batch and resumes once from the saved minute without exposing its call key in the retry.
// test-reason: The guest deadline must elapse while a real PostgreSQL write waits for a lock.
import { decodeJwt } from "jose";
import { expect, it } from "vitest";
import { startWait } from "./played-wait-world.js";
import { truthOf } from "./world-fixture.js";

it("resumes a pending wait after its next save fails", { timeout: 90000 }, async (ctx) => {
  const { call, fixture } = await startWait(ctx);
  const { token, world: scope } = (await call("play_start", { entry: "one" })).value;
  const sql = truthOf(fixture! as never);
  const count = () =>
    sql(
      "select count(*) from clockgrove.events where world_id='" +
        scope.worldId +
        "' and event_type='process.command-attempted'",
    );
  // Hold the first write after the saved stretch until the answer deadline.
  // The sequence survives rollback so only this attempt fails.
  await sql(`CREATE SEQUENCE wait_attempt;
  CREATE FUNCTION interrupt_wait() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
  BEGIN
    IF nextval('public.wait_attempt') = 1 THEN
      SET LOCAL lock_timeout='0';
      PERFORM pg_advisory_xact_lock_shared(3744);
      RAISE EXCEPTION 'interrupted wait';
    END IF;
    RETURN NEW;
  END $$;
  CREATE TRIGGER interrupt_wait BEFORE INSERT ON clockgrove.journal_events FOR EACH ROW
  WHEN (NEW.event_type='process.command-attempted' AND NEW.simulation_time > 181*60000)
  EXECUTE FUNCTION interrupt_wait();`);
  const gate = fixture!.runtime;
  await gate.query("select pg_advisory_lock(3744)");
  const key = ["4111", "1111", "1111", "1111"].join("");
  let retry: string;
  try {
    const { value } = await call("play_act", {
      token,
      key,
      action: { kind: "sleep", minutes: 185 },
    });

    expect(value.outcome).toMatchObject({
      status: "pending",
      code: "world_catching_up",
      retry: expect.any(String),
    });
    retry = value.outcome.retry;
    expect(JSON.stringify(decodeJwt(retry))).not.toContain(key);
    expect(await count()).toBe("180");
  } finally {
    await gate.query("select pg_advisory_unlock(3744)");
  }
  const { value } = await call("play_act", { token, retry });

  expect(value.outcome).toMatchObject({ status: "committed" });
  expect(await count()).toBe("185");
});
