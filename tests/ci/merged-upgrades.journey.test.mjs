// test-tier: 2
// test-seconds: 160
// test-claim: The merge of two branches that each add an unrelated database upgrade passes the
//   whole of pnpm run check and pnpm run db:verify, whichever merged first
// test-reason: It installs and checks the whole repository, which pnpm run check alone takes a
//   minute and a half to do; the tier 0 upgrade tests cover the parts a database change can break
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { repositoryRoot } from "../../scripts/database/lib.mjs";
import {
  branch,
  checkout,
  environment,
  main,
  merge,
  run,
  treeOf,
  useRepository,
} from "../infra/fixtures/upgrade-branches.mjs";

const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repositoryRoot, encoding: "utf8" });
useRepository(tracked.split("\0").filter(Boolean));

const upgrade = (minutes, slug, file, index) => {
  const sql = `CREATE INDEX ${index};\n`;
  return branch(main, minutes, slug, file, (text) => `${text}${sql}`, sql);
};

// A hang guard, not a target: a CI runner takes about twice this file's seconds.
it("passes pnpm run check and pnpm run db:verify after either merge order", {
  timeout: 600_000,
}, async () => {
  const branches = await Promise.all([
    upgrade(
      0,
      "index-cursors",
      "19_feed_cursors.sql",
      "cursors_probe ON clockgrove.member_feed_cursors (tenant_id)",
    ),
    upgrade(
      1,
      "index-tickets",
      "25_media_desk_tickets.sql",
      "tickets_probe ON clockgrove.media_desk_tickets (tenant_id)",
    ),
  ]);
  const orders = await Promise.all(
    [branches, branches.toReversed()].map(async ([first, second]) => {
      const base = await merge(main, first);
      return { base, merged: await merge(base, second) };
    }),
  );
  expect(treeOf(orders[0].merged)).toBe(treeOf(orders[1].merged));
  // One tree, so one checkout and one check; db:verify also reads what main held before the merge.
  const cwd = await checkout(orders[0].merged, false);
  const pnpm = (base, ...args) =>
    run("pnpm", args, {
      cwd,
      // The packages this checkout installed, from pnpm's store: nothing is resolved or downloaded.
      env: { ...environment, CONTRACT_BASE_COMMIT: base, pnpm_config_minimum_release_age: "0" },
      maxBuffer: 256 * 1024 * 1024,
    }).catch(({ stdout, stderr }) => {
      throw new Error(`pnpm ${args.join(" ")}\n${stdout.slice(-8000)}\n${stderr.slice(-8000)}`);
    });
  await pnpm(main, "install", "--offline", "--frozen-lockfile", "--ignore-scripts");
  await pnpm(orders[0].base, "run", "check");
  for (const { base } of orders) {
    const { stdout } = await pnpm(base, "run", "db:verify");
    expect(stdout.match(/equals a fresh installation/gu)).toHaveLength(2);
  }
});
