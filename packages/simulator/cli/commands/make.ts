import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decodeResource, encodeResource, WorldPackError } from "@clockgrove/world-pack-sdk";
import { type CommandSpec, optionValue } from "../args.js";
import { failed, succeed, usage } from "../envelope.js";
import { isFileSystemError, pathExists, readBytes, UnreadableInput } from "../input.js";
import {
  type CheckMadeGame,
  type MadeWorldRecord,
  madeFiles,
  makeWorld,
  replayMadeWorld,
} from "../make-world.js";
import { readableSdkSource, readPackDirectory } from "../pack-source.js";
import { readingOption } from "../reading.js";

/** The made world's record beside its pack. */
export const MADE_WORLD_RECORD = "made-world.json";

/** Writes every file into `out`, all or nothing: a failed write leaves no partial pack. */
async function publish(out: string, files: Record<string, Uint8Array>) {
  let staging: string | undefined;
  try {
    await mkdir(dirname(out), { recursive: true });
    staging = await mkdtemp(join(dirname(out), ".made-"));
    for (const [path, bytes] of Object.entries(files)) {
      const target = join(staging, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes, { flag: "wx" });
    }
    if (await pathExists(out))
      return usage("OUT_EXISTS", "--out", "the output path already exists");
    await rename(staging, out);
    staging = undefined;
    return null;
  } catch (error) {
    if (isFileSystemError(error))
      return usage("OUT_UNWRITABLE", "--out", "the output directory cannot be created");
    throw error;
  } finally {
    if (staging !== undefined) await rm(staging, { recursive: true, force: true });
  }
}

export const make = (checkGame: CheckMadeGame): CommandSpec => ({
  options: ["--pack", "--out"],
  optional: ["--seed", "--record"],
  run: async (options) => {
    const seedText = options["--seed"];
    const recordPath = options["--record"];
    if ((seedText === undefined) === (recordPath === undefined))
      return usage("MALFORMED_VALUE", "--seed", "give exactly one of --seed and --record");
    if (
      seedText !== undefined &&
      (!/^[0-9]+$/u.test(seedText) || !Number.isSafeInteger(Number(seedText)))
    )
      return usage("MALFORMED_VALUE", "--seed", "the seed must be a nonnegative whole number");
    const out = optionValue(options, "--out");
    if (await pathExists(out))
      return usage("OUT_EXISTS", "--out", "the output path already exists");
    let recorded: MadeWorldRecord | undefined;
    if (recordPath !== undefined) {
      const read = await readingOption("--record", async () => {
        const bytes = await readBytes(recordPath);
        try {
          recorded = decodeResource(bytes, MADE_WORLD_RECORD) as MadeWorldRecord;
        } catch (error) {
          if (error instanceof WorldPackError) throw new UnreadableInput("NOT_CANONICAL_BYTES");
          throw error;
        }
        return succeed(null);
      });
      if (read.status !== "ok") return read;
    }
    return readingOption("--pack", async () => {
      const pack = readableSdkSource(await readPackDirectory(optionValue(options, "--pack")));
      let record: MadeWorldRecord;
      let files: Record<string, Uint8Array>;
      if (recorded) {
        const replayed = await replayMadeWorld(pack, recorded);
        if (!replayed.ok) return failed(replayed.refusal);
        record = recorded;
        files = madeFiles(replayed.source);
      } else {
        const made = await makeWorld(pack, Number(seedText), checkGame);
        if (!made.ok) return failed(made.refusal, { skipped: made.skipped });
        record = made.record;
        files = madeFiles(made.source);
      }
      const written = await publish(out, { ...files, [MADE_WORLD_RECORD]: encodeResource(record) });
      return written ?? succeed({ record, files: Object.keys(files).sort() });
    });
  },
});
