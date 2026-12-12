import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Ajv } from "ajv";
import { expect } from "vitest";
import wave8 from "../../../schemas/wave8-entry.schema.json" with { type: "json" };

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

export async function recordFaultResults(
  route: "model-off" | "scripted",
  scope: { tenantId: string; worldId: string; timelineId: string; spaceId: string },
  injection: { file: string; test: string },
  completed: readonly string[],
) {
  const failurePoints = [
    ...completed.map((id) => ({ id, status: "new", injection })),
    { id: "Worker/DO deploy", status: "hosted-pending" },
  ];
  expect(new Set(completed).size).toBe(completed.length);
  const manifest = {
    route: `${route}-faults`,
    scope,
    failurePoints,
    clientScope: ["asset failure"],
  };
  await recordTrace(
    {
      type: "object",
      required: ["failurePoints"],
      properties: {
        failurePoints: { type: "array", items: wave8.properties.failurePoints.items },
      },
    },
    manifest,
  );
  return manifest;
}
