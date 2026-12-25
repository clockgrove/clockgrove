/**
 * How a new Durable Object is given its place, which it then keeps for life: the Worker's setting
 * `OWNER_CREATION` (issue 2072). `worker`, the default: created from the Worker beside the database,
 * without a hint. `hint`: created with the database region's location hint. No imports: the tests of
 * the owner-placement qualification read this file too.
 */
export type OwnerCreation = "worker" | "hint";

export interface OwnerCreationEnvironment {
  readonly DURABLE_OBJECT_LOCATION_HINT?: string | undefined;
  readonly OWNER_CREATION?: string | undefined;
}

/**
 * Whether this isolate runs beside the database. Cloudflare places the Worker's `fetch` handler
 * there (`placement.region`), and only that: a cron, a Queue consumer, a Workflow or another Durable
 * Object runs wherever it does.
 */
let besideDatabase = false;
/** Told by the `fetch` handler, and by an owner that measured itself near. */
export function runsBesideDatabase(): void {
  besideDatabase = true;
}

/**
 * The location hint a Durable Object is asked for with, which counts only when that creates it.
 * Without one Cloudflare creates it close to the caller, which is right for a caller beside the
 * database and wrong for any other, so those still send the region's hint. A setting this code
 * doesn't know is the default.
 */
export function ownerLocationHint(
  env: OwnerCreationEnvironment,
  beside = besideDatabase,
): string | undefined {
  const creation: OwnerCreation = env.OWNER_CREATION === "hint" ? "hint" : "worker";
  return creation === "worker" && beside ? undefined : env.DURABLE_OBJECT_LOCATION_HINT;
}
