import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const skill = path.resolve(import.meta.dirname, "../plugin/skills/make-a-world");
const script = "scripts/capabilities.mjs";

function plan(directory: string, ...ids: string[]) {
  return JSON.parse(
    execFileSync(process.execPath, [path.join(directory, script), "plan", ...ids], {
      encoding: "utf8",
    }),
  );
}

it("declares navigation and scene cue bindings and lists pending capabilities separately", () => {
  expect(plan(skill)).toEqual({ declarations: [], unsupported: [] });
  const pending = ["live-physics", "weather", "time-of-day"];
  const { declarations, unsupported } = plan(
    skill,
    ...pending,
    "navigation",
    "effects",
    "spatial-audio",
  );
  expect(declarations).toMatchObject([
    { id: "navigation", component: "clockgrove.obstacle", status: "supported" },
    { id: "effects", component: "manifest.cueBindings[].effect", status: "supported" },
    { id: "spatial-audio", component: "manifest.cueBindings[].sound", status: "supported" },
  ]);
  expect(unsupported.map((entry: { id: string }) => entry.id)).toEqual(pending);
  expect(unsupported[0]).toMatchObject({
    component: "RigidBody",
    status: "known, not yet supported",
    clients: {
      "three.js": {
        library: "cannon-es",
        licence: "MIT",
        handling: "Step rigid bodies locally and interpolate mesh transforms.",
      },
      Godot: {
        library: "Godot Physics",
        licence: "MIT",
        handling: "Drive RigidBody3D nodes with forces and resolve contacts locally.",
      },
    },
  });
});

it("declares the pack environment for weather and time of day", () => {
  expect(plan(skill, "weather-and-time-of-day")).toEqual({
    declarations: [
      expect.objectContaining({
        id: "weather-and-time-of-day",
        component: "policy.environment",
        status: "supported",
      }),
    ],
    unsupported: [],
  });
});

it("declares supported selections alone and refuses incomplete client metadata", async () => {
  const copy = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "runtime-catalogue-"));
  try {
    await cp(skill, copy, { recursive: true });
    const file = path.join(copy, "references/capabilities.json");
    const entries = JSON.parse(await readFile(file, "utf8"));
    const physics = entries.find((entry: { id: string }) => entry.id === "live-physics");
    const weather = entries.find((entry: { id: string }) => entry.id === "weather");
    physics.status = "supported";
    await writeFile(file, JSON.stringify(entries));
    expect(plan(copy, "weather", "live-physics")).toEqual({
      declarations: [physics],
      unsupported: [weather],
    });

    physics.clients.Godot.licence = "";
    await writeFile(file, JSON.stringify(entries));
    const result = spawnSync(process.execPath, [path.join(copy, script), "check"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe("live-physics.Godot.licence must be non-empty text");
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
});
