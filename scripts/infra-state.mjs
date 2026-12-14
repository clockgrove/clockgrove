// `pnpm infra:state <command> <environment> [argument] --world <dir>`: the owner's tools for a world's
// hosted environment's OpenTofu state in its R2 bucket. Needs INFRA_STATE_BUCKET, INFRA_STATE_ACCESS_KEY_ID
// and INFRA_STATE_SECRET_ACCESS_KEY in the shell. Prints keys, lock holders and ages, never state.
//
//   lock <environment>                       who holds the state lock, and for how long
//   unlock <environment> <lock ID>           clear a stale lock; refuses a younger lock or another ID
//   backups <environment>                    the dated state backups, oldest first
//   restore <environment> <key> [--replace]  copy a backup to the state object; refuses over an
//                                            existing one unless --replace, which backs it up first
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { deployScope, restoresRetiredRoles, stateStoreFor } from "./ci/deployment-authority.mjs";
import { assertRoutingMetadata } from "./ci/routing-metadata.mjs";
import {
  describeLock,
  isBackupKey,
  liveLockMinutes,
  readLock,
  saveBackup,
  scopeKeys,
  scopeName,
  shownKey,
} from "./ci/state-store.mjs";
import { readWorld, readWorldEnvironment, reservedEnvironments } from "./world/repository.mjs";

const usage =
  "infra:state lock|unlock|backups|restore <environment> [lock ID|backup key [--replace]] --world <dir>";

// An OpenTofu lock record held by this tool, so a deploy or plan started meanwhile refuses as it
// would for any held lock. Names the local user only, never the host.
const lockRecord = (store, scope, operation, now) => ({
  ID: randomUUID(),
  Operation: `infra:state ${operation}`,
  Info: "",
  Who: userInfo().username,
  Version: "",
  Created: now.toISOString(),
  Path: `${store.bucket}/${scopeKeys(scope).state}`,
});

// Deletes the lock only while it is still the record this tool wrote.
async function release(store, scope, record) {
  const lock = await readLock(store, scope);
  if (lock?.id === record.ID) await store.delete(scopeKeys(scope).lock);
}

// Clears the lock only when it is the one the owner named and is older than any live run. The
// checked lock is first replaced by this tool's own record, conditional on its ETag, so a lock that
// changed after the check (cleared, then taken by a new run) is never the one deleted.
export async function unlock(store, scope, id, now = new Date()) {
  const lock = await readLock(store, scope);
  assert(lock, `${scopeName(scope)} state is not locked`);
  const description = describeLock(scope, store, lock, now);
  assert(lock.id && lock.id === id, `${description}; the given lock ID does not match`);
  const created = Date.parse(lock.created);
  assert(
    !Number.isNaN(created) && now - created >= liveLockMinutes * 60_000,
    `${description}; a lock younger than ${liveLockMinutes} min may belong to a running deploy, plan or cloud test`,
  );
  const record = lockRecord(store, scope, "unlock", now);
  await store.replace(scopeKeys(scope).lock, JSON.stringify(record), lock.etag);
  await release(store, scope, record);
  return `cleared ${description}`;
}

// Restores a backup into the environment's state object while holding the state lock. Over an
// existing object only with --replace, which first saves that object as a backup and then writes
// only if it is still the version saved.
export async function restore(store, scope, key, { replace = false } = {}, now = new Date()) {
  const keys = scopeKeys(scope);
  assert(isBackupKey(scope, key), `restore takes a backup key ${keys.backups}<name>.tfstate`);
  const backup = await store.get(key);
  assert(backup, `no backup ${shownKey(scope, key)}`);
  const record = lockRecord(store, scope, "restore", now);
  try {
    await store.create(keys.lock, JSON.stringify(record));
  } catch (error) {
    const lock = await readLock(store, scope);
    assert(!lock, lock && `${describeLock(scope, store, lock, now)}; nothing restored`);
    throw error;
  }
  try {
    const current = await store.read(keys.state);
    // Over a present or a lost state alike, refuse a backup from before the SQL-created roles.
    const others = await Promise.all(
      (await store.list(keys.backups))
        .filter((name) => name !== key && isBackupKey(scope, name))
        .map((name) => store.get(name)),
    );
    assert(
      !restoresRetiredRoles([current?.body, ...others].filter(Boolean), backup),
      `${shownKey(scope, key)} predates the SQL-created database roles and holds Neon API roles of those names; plan review would refuse a deploy from it (see docs/runbooks/infrastructure.md, Database roles)`,
    );
    if (!current) {
      await store.create(keys.state, backup);
      return `restored ${store.bucket}/${keys.state} from ${shownKey(scope, key)}`;
    }
    assert(
      replace,
      `${store.bucket}/${keys.state} exists; rerun with --replace to back it up and replace it`,
    );
    const saved = await saveBackup(store, scope, "replaced", current.body, now, [key]);
    await store.replace(keys.state, backup, current.etag);
    return `replaced ${store.bucket}/${keys.state} with ${shownKey(scope, key)}; the replaced object is ${shownKey(scope, saved)}`;
  } finally {
    await release(store, scope, record);
  }
}

export async function main(args, env = process.env, now = new Date()) {
  const at = args.indexOf("--world");
  assert(at >= 0 && args[at + 1], usage);
  const [command, target, argument, flag] = args.toSpliced(at, 2);
  assert(typeof target === "string" && !reservedEnvironments.includes(target), usage);
  const world = await readWorld(args[at + 1]);
  const { config } = await readWorldEnvironment(world, target);
  assertRoutingMetadata(config, target);
  // Every key this command reads or writes is under the (world, environment) pair's own prefix.
  const scope = deployScope(world, target);
  const store = stateStoreFor(scope, config, env);
  switch (command) {
    case "lock": {
      const lock = await readLock(store, scope);
      return lock
        ? describeLock(scope, store, lock, now)
        : `${scopeName(scope)} state is not locked`;
    }
    case "unlock":
      return unlock(store, scope, argument, now);
    case "backups": {
      const keys = await store.list(scopeKeys(scope).backups);
      return keys.length
        ? keys.map((key) => shownKey(scope, key)).join("\n")
        : `${scopeName(scope)} has no state backups`;
    }
    case "restore":
      assert(flag === undefined || flag === "--replace", usage);
      return restore(store, scope, argument, { replace: flag === "--replace" }, now);
    default:
      throw new assert.AssertionError({ message: usage });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(await main(process.argv.slice(2)));
  } catch (error) {
    console.error(
      `infra:state: ${error instanceof assert.AssertionError ? error.message.split("\n")[0] : error.message}`,
    );
    process.exitCode = 1;
  }
}
