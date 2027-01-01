import { now } from "../clock.js";

/** An immediately resolved owner pass can starve timers. Yield a turn without a polling delay. */
export async function continueCatchUp(deadline: number) {
  if (now() >= deadline) return false;
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  return now() < deadline;
}
