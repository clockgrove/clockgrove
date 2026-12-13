import { readFile } from "node:fs/promises";
import path from "node:path";
import { create } from "tar";

export async function archiveAssetgrove(directory, destination) {
  const manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
  await create(
    {
      cwd: directory,
      file: destination,
      prefix: "package/",
      portable: true,
      strict: true,
      // Fast local compression avoids recompressing the pinned runtime at npm's publication level.
      gzip: { level: 1 },
    },
    [
      "package.json",
      "dist",
      "skills",
      "policy",
      "LICENSE",
      "THIRD_PARTY_NOTICES.txt",
      ...manifest.bundledDependencies.map((name) => `node_modules/${name}`),
    ],
  );
}
