import { Buffer } from "node:buffer";

export type Recordings = Map<string, string>;
// One cache per factory. Tenant and model select the towns whose cues can be reused.
export type SoundCache = Map<string, Map<string, Recordings>>;
export type MadeSound = { name: string; type: string; data: string };

// Append after resolving deployed assets so a recording never replaces an author file.
export function soundInput(input: string, recordings?: Recordings) {
  if (!recordings?.size) return input;
  const body = JSON.parse(input);
  const files = { ...body.files };
  const kept: Record<string, string> = {};
  for (const [name, data] of recordings) {
    let path = "kept/" + name;
    while (Object.hasOwn(files, path)) path += "_";
    kept[name] = path;
    files[path] = data;
  }
  return JSON.stringify({ ...body, files, kept }) + "\n";
}

// Keep the player's frame self-contained even if the factory returned only recordings.
export function splitSounds(frame: Uint8Array): { frame: Uint8Array; made?: MadeSound[] } {
  const end = frame.indexOf(10);
  if (end < 0) throw new Error("Missing sound header");
  const { made, length, ...header } = JSON.parse(new TextDecoder().decode(frame.subarray(0, end)));
  if (made === undefined) return { frame };
  const bytes = frame.subarray(end + 1);
  if (!Array.isArray(made) || !Number.isSafeInteger(length) || length < 0 || length > bytes.length)
    throw new Error("Invalid sound frame");
  let offset = length;
  const sounds = made.map(({ name, type, length: size }) => {
    if (
      typeof name !== "string" ||
      !/^[a-f0-9]{64}$/u.test(name) ||
      typeof type !== "string" ||
      !type.startsWith("audio/") ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      offset + size > bytes.length
    )
      throw new Error("Invalid recording");
    const data = Buffer.from(bytes.subarray(offset, offset + size)).toString("base64");
    offset += size;
    return { name, type, data };
  });
  if (offset !== bytes.length) throw new Error("Unexpected sound bytes");
  return {
    frame: Buffer.concat([Buffer.from(JSON.stringify(header) + "\n"), bytes.subarray(0, length)]),
    made: sounds,
  };
}

type Query = (sql: string, values: readonly unknown[]) => Promise<readonly unknown[]>;

export async function soundShelf(
  query: Query,
  cache: SoundCache,
  tenant: string,
  dispatch: string,
  model: string,
) {
  const scope = JSON.stringify([tenant, model]);
  const towns = cache.get(scope) ?? new Map<string, Recordings>();
  cache.set(scope, towns);
  const held = Object.fromEntries(Array.from(towns, ([town, cues]) => [town, [...cues.keys()]]));
  const rows = (await query("SELECT * FROM clockgrove.read_media_sounds($1,$2,$3,$4,$5)", [
    dispatch,
    model,
    JSON.stringify(held),
  ])) as { town: string; name: string | null; recording: Uint8Array | null }[];
  const town = rows[0]?.town;
  if (!town) throw new Error("Missing sound reservation");
  const recordings = towns.get(town) ?? new Map<string, string>();
  towns.set(town, recordings);
  for (const { name, recording } of rows)
    if (name && recording) recordings.set(name, Buffer.from(recording).toString("base64"));
  return {
    recordings,
    async keep(made: MadeSound[]) {
      const entries = await Promise.all(
        made.map(async (sound) => ({
          ...sound,
          key: Buffer.from(
            await crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(JSON.stringify(["sound", sound.name, model])),
            ),
          ).toString("hex"),
        })),
      );
      const inserted = (await query("SELECT * FROM clockgrove.keep_media_sounds($1,$2,$3,$4,$5)", [
        dispatch,
        model,
        JSON.stringify(entries),
      ])) as { name: string }[];
      // A concurrent winner's bytes will come from PostgreSQL on the next read.
      const won = new Set(inserted.map((row) => row.name));
      for (const { name, data } of made) if (won.has(name)) recordings.set(name, data);
    },
  };
}
