import { Buffer } from "node:buffer";

export type Recordings = Map<string, string>;
// One cache per factory. Tenant and model select the towns whose cues can be reused.
export type SoundCache = Map<string, Map<string, Recordings>>;
export type MadeSound = { name: string; type: string; data: string };

// Same input cap as media-factory/runner.mjs, including the final newline.
const frameLimit = 32 * 1024 * 1024;

// Append after resolving deployed assets so a recording never replaces an author file.
function soundInput(
  body: { files?: Record<string, string> },
  recordings: Recordings,
  names: Iterable<string>,
) {
  const files = { ...body.files };
  const kept: Record<string, string> = {};
  let bytes = 0;
  for (const name of names) {
    const data = recordings.get(name);
    if (!data) continue;
    let path = "kept/" + name;
    while (Object.hasOwn(files, path)) path += "_";
    kept[name] = path;
    // Base64 needs no escaping. Count it before allocating the full JSON string.
    files[path] = "";
    bytes += data.length;
    if (bytes > frameLimit) return;
  }
  const job = { ...body, files, kept };
  if (Buffer.byteLength(JSON.stringify(job)) + bytes + 1 > frameLimit) return;
  for (const [name, path] of Object.entries(kept)) files[path] = recordings.get(name)!;
  return JSON.stringify(job) + "\n";
}

export async function sendWithSounds(
  input: string,
  recordings: Recordings | undefined,
  send: (body: string) => Promise<Response>,
): Promise<Response> {
  if (!recordings?.size) return send(input);
  const body = JSON.parse(input);
  const full = soundInput(body, recordings, recordings.keys());
  if (full) return send(full);
  // Only the factory understands turn, memory and look semantics. Never retry a paid POST.
  const lookup = JSON.stringify({ ...body, making: undefined, listSounds: true }) + "\n";
  const refused = () => new Response(null, { status: 422 });
  if (Buffer.byteLength(lookup) > frameLimit) return refused();
  let selected;
  try {
    const response = await send(lookup);
    if (response.status === 503) return response;
    if (!response.ok) return refused();
    const { wanted } = (await response.json()) as { wanted: string[] };
    if (!Array.isArray(wanted)) return refused();
    selected = soundInput(body, recordings, wanted);
  } catch {
    return refused();
  }
  return selected ? send(selected) : refused();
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
