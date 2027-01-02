// test-tier: 1
// test-seconds: 27
// test-claim: A private player pages through exactly the words they heard from join, until removal or world expiry.
//   Private authors can opt out and towns still opt in.
// test-reason: Real MCP guests cross Worker, replay, membership and PostgreSQL deletion boundaries.
import { expect, it, onTestFinished } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestWorlds } from "./guest-shared-world.js";

it("keeps the town setting", async () => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("town", true);
  const { token } = (await call("play_join")).value;
  expect((await call("play_notebook", { token })).value.error).toBe("no-notebook");
});

it("pages a private story from join until removal and expiry", async () => {
  const start = await guestWorlds(onTestFinished);
  const { call, fixture } = await start("home", true, undefined, { time: "either" });
  async function play(name: string, args: Record<string, unknown> = {}) {
    const result = await call(name, args);
    expect(result.error, result.value.error).toBe(false);
    return result.value;
  }
  const host = await play("play_start", { time: "play" });
  const say = async (text: string) =>
    expect(
      (await play("play_act", { token: host.token, action: { kind: "say", text } })).outcome.status,
    ).toBe("committed");
  const other = await play("play_join", { invitation: host.invitation });
  await say("Before arrival");
  const { token, personaId } = await play("play_join", { invitation: host.invitation });
  const whisper = await play("play_act", {
    token: host.token,
    action: { kind: "whisper", personId: other.personaId, text: "Only for you" },
  });
  expect(whisper.outcome.status).toBe("committed");
  const words = Array.from({ length: 21 }, (_, i) => `Lantern ${i}`);
  for (const word of words) await say(word);
  const heard = await play("play_look", { token });
  expect(heard.speech.map((s: { text: string }) => s.text)).toEqual(words);
  const book = await play("play_notebook", { token });
  expect(book.entries.flatMap((e: { said?: string }) => (e.said ? [e.said] : []))).toEqual(words);
  await say("Still unread");
  const latest = await play("play_recap", { token });
  expect(latest.latest).toHaveLength(20);
  expect(latest.earlier).toEqual(expect.any(String));
  const older = await play("play_recap", { token, before: latest.earlier });
  expect(older.latest.length).toBeLessThanOrEqual(20);
  expect(older.earlier).toBeUndefined();
  expect([...older.latest, ...latest.latest]).toEqual(heard.items);
  expect((await play("play_look", { token })).speech).toMatchObject([{ text: "Still unread" }]);
  await play("play_remove", { token: host.token, personId: personaId });
  for (const name of ["play_recap", "play_notebook"])
    expect((await call(name, { token })).value.error).toBe("player-removed");
  const privateWorldId = host.world.worldId;
  const give = { token: host.token, operation: "give-up", privateWorldId };
  const { confirmation } = await play("play_start", give);
  expect((await play("play_start", { ...give, confirmation })).status).toBe("given-up");
  const sql = (q: string) => adminSql(fixture!.environment, q);
  expect(await sql("SELECT clockgrove.expire_idle_worlds(20)")).toBe("1");
  expect(
    await sql(`SELECT count(*) FROM clockgrove.events WHERE world_id='${privateWorldId}'`),
  ).toBe("0");
  const off = await start("off", true, undefined, { policy: { notebook: false } });
  const alone = (await off.call("play_start")).value;
  expect((await off.call("play_notebook", { token: alone.token })).value.error).toBe("no-notebook");
});
