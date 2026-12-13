import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { buildBrowserHost } from "../../scripts/browser-host/build.mjs";

it("builds one self-contained browser host and loopback ES module with its exact size receipt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "clockgrove-browser-host-"));
  try {
    const receipt = await buildBrowserHost(directory);
    const bytes = await readFile(join(directory, "host.mjs"));
    expect(receipt).toEqual({
      format: "esm",
      platform: "browser",
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    expect(JSON.parse(await readFile(join(directory, "size.json"), "utf8"))).toEqual(receipt);
    const host = await import(pathToFileURL(join(directory, "host.mjs")).href);
    expect(typeof host.createInMemoryWorldHost).toBe("function");
    expect(typeof host.loopbackTransport).toBe("function");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
