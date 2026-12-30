import { readFileSync } from "node:fs";
import { freemem } from "node:os";
import path from "node:path";

/**
 * The memory this process may still take, in bytes: what the machine has free, or less where a
 * control group around the process has a limit. Node's `availableMemory` reads only the process's own
 * group, and a builder's limit stands on one above it. File cache gives way, so it counts as free.
 */
export function freeMemory({
  free = freemem(),
  groups = "/sys/fs/cgroup",
  own = "/proc/self/cgroup",
} = {}) {
  let group;
  try {
    group = /^0::(.+)$/mu.exec(readFileSync(own, "utf8"))?.[1];
  } catch {
    // No control groups on this system.
  }
  if (group === undefined) return free;
  let least = free;
  // The top one too: in a container it is the container's own group and has its limit.
  for (let at = path.posix.join("/", group), last = false; !last; at = path.posix.dirname(at)) {
    last = at === "/";
    try {
      const read = (name) => readFileSync(path.join(groups, at, name), "utf8");
      const limit = Number(read("memory.max"));
      if (!Number.isFinite(limit)) continue;
      const cache = [...read("memory.stat").matchAll(/^(?:in)?active_file (\d+)$/gmu)];
      const used = cache.reduce(
        (sum, [, bytes]) => sum - Number(bytes),
        Number(read("memory.current")),
      );
      least = Math.min(least, Math.max(0, limit - used));
    } catch {
      // A group without the memory controller sets no limit.
    }
  }
  return least;
}
