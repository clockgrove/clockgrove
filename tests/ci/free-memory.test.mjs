// test-tier: 0
// test-seconds: 0.1
// test-claim: Test lanes count the memory limit of every control group around them, and file cache as free
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { freeMemory } from "../../scripts/lib/free-memory.mjs";

it("takes the least that the machine or any group around the process has free", () => {
  const groups = mkdtempSync(join(tmpdir(), "clockgrove-free-memory-"));
  const own = join(groups, "own");
  const group = (name, max, current, cache) => {
    mkdirSync(join(groups, name), { recursive: true });
    writeFileSync(join(groups, name, "memory.max"), max + "\n");
    writeFileSync(join(groups, name, "memory.current"), current + "\n");
    writeFileSync(
      join(groups, name, "memory.stat"),
      "anon 1\ninactive_file " + cache + "\nactive_file 0\n",
    );
  };
  try {
    writeFileSync(own, "0::/stage/command\n");
    group("stage/command", "max", 500, 0);
    expect(freeMemory({ free: 9000, groups, own })).toBe(9000);
    group("stage", "1000", 700, 200);
    expect(freeMemory({ free: 9000, groups, own })).toBe(500);
    expect(freeMemory({ free: 300, groups, own })).toBe(300);
    expect(freeMemory({ free: 9000, groups, own: join(groups, "none") })).toBe(9000);
    writeFileSync(own, "0::/\n");
    group(".", "1000", 900, 0);
    expect(freeMemory({ free: 9000, groups, own })).toBe(100);
  } finally {
    rmSync(groups, { recursive: true, force: true });
  }
});
