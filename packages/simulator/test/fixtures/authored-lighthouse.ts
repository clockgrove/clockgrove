import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { REPO_ROOT } from "../../cli/repo.js";

const VISITORS = "policies/visitors.json";

const inflated = (text: string): Buffer => inflateRawSync(Buffer.from(text, "base64"));
/** An MP4 of one red 16 by 16 frame and no sound, as a video encoder wrote it. */
export const FILM = inflated(
  "fVI9SwNBEH2XqASxSOEXkiKGtKKRaKUYUCGFrWIhwuZ2Y5bcesfteqigIFhYWforxNZOAtpZaGspgghaaJdGo7sm3CV+DPtuP+btzM68A5Auqx2PS1cAMeiZS3eSBHZOePkcgETZZwxARlCiAAyyo0MMND5ebva7pyuP45dvi/J47wCIvQrXDQA4IqhQtFn8ycCCHqFZ7azOfQH/WgyIzSmfVAGsqarJGf8ZTef+P8+veZNNAFlGlQSQYo5U4Y1mXHPXOheUEwBpQTtrLxgsX5nNWIU6fssTcMqizBVOmVskm9RhmmOVBN8sA+gPhAkafWaWfvtS1GflSBl9W76T/l5bGalKDoALqSSNcM60vH+0QhedRBEwMIy+JRLYaYeXtien878JMdxoAMiTwJ63KHob9xjaoOg9vVuvLWhJuvQnMVM8WbXQU3l+uM7U3ut1k8sj0mu+QqO/pPxWi29b0aUy7UfIMwKlpJJ2+3kYRyq52/SNhGe2G+FPAJjdokrLNiWYmbWNRiUSlPvE85xouQn+9R98Ag==",
);
/** A tenth of a second of silence, as a sound encoder wrote it: an M4A. */
export const SOUND = inflated(
  "lVGxTgJBEH17gFBQUEAkhsQzgU4bg3Ym2NFYGS2MzcEccLLLXW4WEq229Cf8Elu/wT8w8S/QPY6woDFxcpe72XnzZt4+AK2Rfkyuupc+4MF+I45VxPEpgMooDUMANUWBFk2/bF/Ae1dxvAAg1WJC2IrCJwCCgH02IbZRu3kPf4YHeB2dBlMA93qazSz8wubuIsT/57ZD0gygFUrWTgcBxbxXvCiKAgC+ol3thz2g7N+8ZcnJhGS6rnA8n7nI63g+o34wIxlajOiraDayF81qi7RNq/MWpeHIWag6T6W/+hdV1gMJ4IE1k4O5U0k3+CFboLZeFcB5yMSZbcaYDgSKxpj9XiMrvhpANEvGmFLj+fYDe8YY4VnprLNryq2x7MV8SsFu1WLNQ2ey2OBQZ81Pea2Yn9dZD2MHfwzggMcJ2SSNpVz3L5cZ+2CcYFNx2S/mpK3mMxXqtfYj1whFURokiXTNqETfbn8B",
);
export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Writes the shared lighthouse in `pack` with `media` on its things, by id, and `files` in its
 * `media/` directory. `policy` adds to its visitor policy, and `id` renames it.
 */
export async function writeAuthoredLighthouse(
  pack: string,
  media: Readonly<Record<string, object | undefined>>,
  files: Readonly<Record<string, Uint8Array>>,
  options: { id?: string; policy?: object; encode?: (policy: unknown) => Uint8Array } = {},
): Promise<void> {
  await rm(join(pack, "resources"), { recursive: true, force: true });
  await cp(join(REPO_ROOT, "examples/world-packs/shared-lighthouse"), pack, { recursive: true });
  const at = join(pack, "resources", VISITORS);
  const policy = decodeResource(await readFile(at), VISITORS) as { entities: { id: string }[] };
  const entities = policy.entities.map((thing) =>
    media[thing.id] ? { ...thing, media: media[thing.id] } : thing,
  );
  const bytes = (options.encode ?? encodeResource)({ ...policy, entities, ...options.policy });
  await writeFile(at, bytes);
  const manifest = JSON.parse(await readFile(join(pack, "manifest.json"), "utf8"));
  if (options.id) manifest.id = options.id;
  manifest.policies.find((one: { path: string }) => one.path === VISITORS).sha256 = sha256(bytes);
  await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(pack, "media", name)), { recursive: true });
    await writeFile(join(pack, "media", name), content);
  }
}
