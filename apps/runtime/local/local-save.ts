import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { discardUnpublishedWorld } from "../../../scripts/database/lib.mjs";
import type { LocalWorldOptions } from "./world.js";

export type SaveOptions = Pick<LocalWorldOptions, "seed" | "scenario" | "grantPlayerMoveObject">;

/** The CLI alone opts in. The lookup key stays fixed when the author edits the pack. */
export async function openLocalSave(
  pack: string,
  contentHash: string | undefined,
  options: SaveOptions,
) {
  const variant = [pack, options.seed, options.scenario, !!options.grantPlayerMoveObject];
  const directory = path.resolve(
    process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"),
    "clockgrove",
    "worlds",
    createHash("sha256").update(JSON.stringify(variant)).digest("hex"),
  );
  if (contentHash !== undefined) await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.())
    throw new Error(`Local save needs an owner-private directory: ${directory}`);

  // A SQLite write lock goes away even on SIGKILL. It covers the guest store and Worker
  // resources as well as PostgreSQL, including the time spent stopping an orphan server.
  const lock = new DatabaseSync(path.join(directory, "lock.sqlite"));
  try {
    try {
      lock.exec("BEGIN IMMEDIATE");
    } catch (cause) {
      throw new Error(`Cannot lock local save (already running?): ${directory}`, { cause });
    }
    const manifest = path.join(directory, "save.json");
    const stored = await readFile(manifest, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    const resume = stored !== undefined;
    if (!resume && contentHash === undefined) throw new Error(`No published save in ${directory}`);
    const secret = () => randomBytes(32).toString("hex");
    const keys = resume
      ? JSON.parse(stored)
      : {
          contentHash,
          password: secret(),
          artifact: secret(),
          mcp: secret(),
          signing: secret(),
          webhook: secret(),
        };
    if (contentHash !== undefined && keys.contentHash !== contentHash)
      throw new Error(
        `Pack changed and is incompatible with the saved worlds in ${directory}. Restore the pack or use --ephemeral.`,
      );
    for (const key of [keys.password, keys.artifact, keys.mcp, keys.signing, keys.webhook])
      if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key))
        throw new Error(`Invalid local save in ${directory}`);
    const encoded = (hex: string) => Buffer.from(hex, "hex").toString("base64url");
    const root = path.join(directory, "world");
    // Only publish the save once provisioning and scenario setup have succeeded.
    // Never initialize over a previously published database.
    if (!resume) {
      // Process death releases the lock without running close().
      await discardUnpublishedWorld(root);
      await mkdir(root, { mode: 0o700 });
    }
    let published = resume;
    return {
      directory,
      root,
      resume,
      artifact: encoded(keys.artifact),
      mcp: encoded(keys.mcp),
      signing: String(keys.signing),
      webhook: String(keys.webhook),
      database: { directory: root, password: String(keys.password), resume },
      async publish() {
        if (published) return;
        const pending = manifest + ".pending";
        // Node's permission model disallows fsync even on writable paths. The rename
        // publishes only a complete file in either mode.
        await writeFile(pending, JSON.stringify(keys), { mode: 0o600, flush: !process.permission });
        await rename(pending, manifest);
        published = true;
      },
      async close() {
        try {
          if (!published) await discardUnpublishedWorld(root);
        } finally {
          lock.close();
        }
      },
    };
  } catch (error) {
    lock.close();
    throw error;
  }
}
