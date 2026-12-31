import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const pages = "scripts/check-living-pages.mjs";

// Keys are issue and acceptance numbers. Bare names are runtime PostgreSQL journeys.
const proofs = {
  2839: {
    1: [
      "apps/runtime/test/play-coverage.journey.test.ts",
      "play-data",
      "guest-shared-words",
      "living-lock",
      "living-works",
    ],
    2: ["living-look", "offered-acts", "offered-crossings", "element-readings"],
    3: ["dark-touch", "dark-ways", "dark-people", "darkness"],
    4: ["examining", "examining-people", "deliberate-senses"],
    5: ["solo-return", "private-world-map", "dark-ways"],
    6: ["known-hints", "goal-hints", "hint-progress"],
    7: ["solo-return", "play-why-handling", "score", "score-witness"],
    8: ["solo-return", "private-recap", "notebook", "guest-words-recap"],
    9: ["private-world-undos", "saved-point", "private-world-lifecycle"],
    10: ["final-death", "setback-places", "irreversible", "falling-loads"],
    11: ["guest-shared-words", "guest-words-recap"],
    12: ["play-care", "living-harm", "rest", "living-lock"],
    13: ["skill-stakes", "apps/runtime/test/clash.postgres.test.ts"],
    14: ["private-chance", "private-streams", "private-deals"],
    15: ["solo-return", "local-save", "my-worlds", "private-guests"],
    16: ["private-world-entry", "invitation-door", "private-world-inspection"],
    17: ["solo-return"],
    18: ["act-refusals", "element-refusals", "play-clock"],
  },
  2840: {
    1: ["friends-world", "invitation-door", "play-leader", "play-remove", "world-invitations"],
    2: ["friends-world", "player-names", "world-roster"],
    3: ["friends-world", "holding-for", "guest-shared-lift", "guest-way-help", "friend-gifts"],
    4: ["friends-world", "guest-shared-speech"],
    5: ["friends-world", "onlookers"],
    6: ["remote-consent", "leave-for-good"],
    7: ["group-things", "living-passage"],
    8: ["sealed-rounds-mcp", "sealed-rounds"],
    9: ["private-world-undo", "private-only-lifecycle", "shared-skip"],
    10: ["waiting-news", "news-signals"],
    11: ["my-worlds", "guest-pass"],
    12: ["private-world-personal-details"],
    13: ["leave-for-good", "world-news"],
    14: ["leave-for-good", "play-remove"],
    15: ["packages/application/test/game-targets.journey.test.ts"],
    16: ["friends-world", "games"],
    17: ["ruling-meanwhile"],
    18: ["friends-world", "holdings"],
  },
  2841: {
    1: ["living-residents"],
    2: ["resident-background", "resident-deeds"],
    3: ["resident-regard", "resident-warnings", "packages/kernel/test/deeds.test.ts"],
    4: ["resident-decisions", "resident-promises"],
    5: ["packages/application/test/helper-rounds.journey.test.ts", "resident-clocks"],
    6: ["resident-discretion"],
    7: ["packages/application/test/resident-play.journey.test.ts"],
    8: ["play-why"],
    9: ["resident-game-dispatch"],
    10: ["living-residents"],
    11: ["visitor-names"],
    12: ["living-residents"],
    13: ["resident-media"],
    14: ["living-residents"],
    15: [
      "resident-game-memory",
      "apps/media-factory/test/player-names.journey.test.mjs",
      "packages/application/test/resident-choices.journey.test.ts",
      "play-radio-words",
      "play-art",
    ],
  },
  2842: {
    1: [
      "living-whole",
      "packages/kernel/test/resident-rounds.journey.test.ts",
      "packages/application/test/visitor-safeguards.journey.test.ts",
    ],
    2: ["living-whole", "damage-history", "falling-loads"],
    3: [
      "living-whole",
      "packages/kernel/test/element-perception.journey.test.ts",
      "packages/kernel/test/water-perception.journey.test.ts",
      "packages/kernel/test/broken-amounts.journey.test.ts",
    ],
    4: ["living-whole", "packages/application/test/orders.journey.test.ts", "lamp-notices"],
    5: [
      "living-whole",
      "packages/application/test/visitor-safeguards.journey.test.ts",
      "living-lock",
    ],
    6: ["living-whole", "packages/application/test/hidden-needs.journey.test.ts"],
    7: [
      "living-whole",
      "packages/application/test/visitor-safeguards.journey.test.ts",
      "packages/application/test/hidden-needs.journey.test.ts",
      "packages/kernel/test/broken-amounts.journey.test.ts",
    ],
    8: ["living-whole", "score", "games"],
    9: ["living-whole", "packages/application/test/hidden-needs.journey.test.ts"],
    10: ["living-whole", "packages/kernel/test/harm.journey.contract.test.ts", "living-harm"],
    11: ["living-whole", "living-things"],
    12: ["living-whole", "damage-history"],
    13: ["living-whole", "packages/kernel/test/restore.journey.test.ts"],
    14: [
      "living-whole",
      "packages/application/test/visitor-safeguards.journey.test.ts",
      "damage-history",
    ],
  },
  2843: {
    1: ["private-world-pictures"],
    2: ["play-painting-pending"],
    3: ["play-sounds"],
    4: ["play-art", "world-media"],
    5: ["why-comic"],
    6: ["media-authored"],
    7: ["media-send", "player-media-retention"],
    8: ["player-media-deletion"],
    9: [
      "apps/runtime/test/media-withdrawn-replay.postgres.test.ts",
      "player-media-intake",
      "apps/runtime/test/expired-media.postgres.test.ts",
    ],
    10: ["play-turn-media"],
    11: ["private-world-pictures", "apps/runtime/test/media-withdrawn-replay.postgres.test.ts"],
    12: ["apps/runtime/test/media-brought-words.postgres.test.ts"],
    13: ["game-knowledge"],
    14: ["told-narrator"],
    15: ["apps/media-factory/test/provider.journey.test.mjs"],
    16: ["media-marked", "media-torn-authored"],
    17: ["apps/runtime/test/object-retries.postgres.test.ts"],
    18: ["game-knowledge", "guest-sounds"],
    19: ["packages/application/test/media-search.journey.test.ts"],
  },
  2844: {
    1: ["packages/world-pack-sdk/test/living-pages.test.ts"],
    2: ["packages/world-pack-sdk/test/contradictions.journey.contract.test.ts"],
    3: ["packages/world-toolchain/test/living-report.journey.test.ts"],
    4: ["packages/world-toolchain/test/living-branches.journey.test.ts"],
    5: [
      "packages/world-toolchain/test/living-shared.journey.test.ts",
      "packages/create-clockgrove/test/living-games.journey.test.ts",
    ],
    6: [
      "packages/world-toolchain/test/playtest-compare.journey.test.ts",
      "packages/world-toolchain/test/living-score.journey.test.ts",
    ],
    7: [
      "packages/world-toolchain/test/living-replay.journey.test.ts",
      "packages/world-toolchain/test/living-examples.journey.test.ts",
    ],
    8: [
      "packages/simulator/test/cli/confrontation-brief.journey.test.ts",
      "packages/simulator/test/cli/build.journey.test.ts",
      "packages/world-toolchain/test/author-load.journey.test.ts",
      "living-tower",
      "packages/world-toolchain/test/made-towers.journey.test.ts",
      "packages/create-clockgrove/test/text-world.journey.test.ts",
    ],
    9: ["packages/world-toolchain/test/local-world.journey.test.ts"],
    10: [
      "packages/create-clockgrove/test/scaffold.journey.test.ts",
      "packages/create-clockgrove/test/publish.journey.test.ts",
      "packages/simulator/test/cli/pack-media.journey.test.ts",
    ],
    11: ["packages/create-clockgrove/test/living-games.journey.test.ts"],
    12: [
      "packages/world-toolchain/test/purchase-win.journey.test.ts",
      "packages/create-clockgrove/test/living-games.journey.test.ts",
    ],
    13: ["packages/simulator/test/cli/knowledge.journey.test.ts"],
    14: ["packages/world-toolchain/test/script-play.journey.test.ts"],
    15: [
      "packages/world-toolchain/test/author-load.journey.test.ts",
      "packages/world-toolchain/test/conformance.journey.test.ts",
      "packages/simulator/test/cli/confrontation-brief.journey.test.ts",
      "packages/create-clockgrove/test/requests.journey.test.ts",
      "packages/create-clockgrove/test/skill.journey.test.ts",
    ],
    16: ["packages/application/test/marks.journey.test.ts", "visitor-journal"],
    17: ["packages/world-toolchain/test/living-examples.journey.test.ts"],
  },
  2845: {
    1: ["private-world-inspection"],
    2: ["private-owner-events"],
    3: ["living-inspection"],
    4: ["private-fork"],
    5: ["living-admission", "living-crisis"],
    6: ["living-refusals"],
    7: ["crossing-restart"],
    8: ["living-inspection"],
    9: ["living-client", "waiting-acts"],
    10: ["living-events"],
    11: ["living-client"],
    12: ["living-issuer"],
    13: ["play-view"],
    14: [pages],
    15: ["apps/runtime/test/body-refusals.journey.test.ts"],
    16: ["guest-undo-replay"],
    17: ["living-issuer"],
    18: ["living-gone", "guest-rollback"],
    19: ["tests/infra/world-cloud-check.journey.test.mjs"],
    20: ["local-save"],
    21: ["apps/runtime/test/thing-rows.postgres.test.ts"],
    22: ["living-secrets"],
    23: [pages],
    24: ["living-inspection"],
    25: ["living-inspection"],
    26: ["guest-shared-attempt"],
  },
};

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function run(command, ...args) {
  console.log("$", command, ...args);
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.status !== 0) {
    fail(`Failed: ${args.join(" ")} (${result.error ?? result.signal ?? result.status})`);
  }
}

const files = new Set();
// Last acceptance number in each of the seven lists frozen by #2191, entry 7.
const lastEntry = { 2839: 18, 2840: 18, 2841: 15, 2842: 14, 2843: 19, 2844: 17, 2845: 26 };
for (const [issue, count] of Object.entries(lastEntry)) {
  for (let entry = 1; entry <= count; entry++) {
    const names = proofs[issue]?.[entry];
    if (!names?.length) {
      fail(`Missing proof for #${issue} entry ${entry}`);
      continue;
    }
    const paths = names.map((name) =>
      name.includes("/") ? name : `apps/runtime/test/${name}.journey.postgres.test.ts`,
    );
    console.log(`#${issue} entry ${entry}: ${paths.join(", ")}`);
    for (const path of paths) files.add(path);
  }
}

const runtime = [];
for (const file of files) {
  if (!statSync(resolve(root, file), { throwIfNoEntry: false })?.isFile()) {
    fail(`Missing proof file: ${file}`);
  } else if (file === pages) {
    run(process.execPath, file);
  } else if (file.startsWith("apps/runtime/") && file.endsWith(".postgres.test.ts")) {
    runtime.push(file);
  } else {
    run("pnpm", "run", "test:one", file);
  }
}
// Share the runtime build and database. Three workers keep this stage within local memory.
if (runtime.length) run("pnpm", "run", "test:runtime", "--maxWorkers=3", ...runtime);
