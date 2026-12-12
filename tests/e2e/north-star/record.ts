import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Ajv } from "ajv";
import { expect } from "vitest";

export async function recordTrace(schema: object, manifest: { route: string }) {
  const json = JSON.stringify(manifest);
  const validate = new Ajv().compile(schema);
  const valid = validate(JSON.parse(json));
  expect(valid, JSON.stringify(validate.errors)).toBe(true);
  const directory = process.env.NORTH_STAR_TRACE_DIR;
  if (directory) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, `${manifest.route}.json`), json, { mode: 0o600 });
  }
}
