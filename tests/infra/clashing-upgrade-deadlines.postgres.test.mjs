// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 11
// test-claim: db:verify refuses two upgrades that set different deadlines, and accepts times that
//   differ only by when each deploy ran
import { expect, it } from "vitest";
import { branch, main, merge, useRepository, verify } from "./fixtures/upgrade-branches.mjs";

useRepository();

const file = "25_media_desk_tickets.sql";
const same = (text) => text;

it.concurrent("refuses two upgrades that set different deadlines", async () => {
  const expiry = (minutes) =>
    `UPDATE clockgrove.media_desk_tickets SET expires_at = issued_at + interval '${minutes} minutes';\n`;
  const withA = await merge(main, await branch(main, 1, "five", file, same, expiry(5)));
  const b = await branch(main, 0, "twenty", file, same, expiry(20));
  const { passed, output } = await verify(withA, await merge(withA, b));
  expect(passed, output).toBe(false);
  expect(output).toContain(`its rows depend on whether it was also deployed from`);
  expect(output).toContain("clockgrove.media_desk_tickets: ");
});

it.concurrent("accepts two upgrades that each set a deadline from the time they run", async () => {
  const expiry = (kind) =>
    `UPDATE clockgrove.media_desk_tickets SET expires_at = clock_timestamp() + interval '5 minutes' WHERE kind = '${kind}';\n`;
  const withA = await merge(main, await branch(main, 1, "photo", file, same, expiry("photo")));
  const b = await branch(main, 0, "sound", file, same, expiry("sound"));
  const { passed, output } = await verify(withA, await merge(withA, b));
  expect(passed, output).toBe(true);
});
