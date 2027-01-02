import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  buildWorldPack,
  type FactProposalPort,
  type PlainFactRecord,
} from "@clockgrove/world-pack-sdk";
import { expect, it, vi } from "vitest";
import { PACK_COMMANDS } from "../cli/commands/pack.js";
import { buildPorts } from "../cli/ports.js";
import { createSimulatorPackPorts } from "../src/index.js";
import { temporaryDirectory } from "./cli/helpers.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

const ports = { sha256: sha256Hex };
const packPorts = createSimulatorPackPorts(ports);
const SECRET = "porcelain";
const OTHER_ROOM = "terracotta";
function scripted() {
  const requests: Parameters<FactProposalPort["propose"]>[0][] = [];
  const port: FactProposalPort = {
    budget: 100,
    propose: async (request) => {
      requests.push(request);
      if (request.subject !== "beacon.hammer") return { kind: "failed", code: "no-answer" };
      const values = {
        mass: 3000,
        size: "hand",
        material: "iron",
        holds: "juice",
        amount: 1,
        capacity: 2,
      };
      return { kind: "proposed", values: { ...values, condition: "chipped at the claw" } };
    },
  };
  return { requests, port };
}

async function build(source: unknown, factProposal?: FactProposalPort) {
  const built = await buildWorldPack(source, {
    ...packPorts,
    ...(factProposal && { factProposal }),
  });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  return built.value;
}

it("proposes a hammer's facts only once and preserves author edits", async () => {
  const source = await lighthouseSource((policy) => policy);
  const { requests, port } = scripted();
  const built = await build(source, port);
  const things = ["master", "larder", "cistern", "pilot", "lamp", "hammer", "desk", "chair"];
  const places = ["hall", "gallery", "tower", "store"];
  expect(requests.map(({ subject, kind }) => `${kind} ${subject}`)).toEqual([
    ...[...things, "chest", "axe-01", "glass"].map((id) => `thing beacon.${id}`),
    ...places.map((id) => `place beacon.${id}`),
  ]);
  expect(requests[5]).toEqual({
    subject: "beacon.hammer",
    kind: "thing",
    name: "Hammer",
    description: "A claw hammer with a worn ash handle.",
    facts: ["mass", "size", "condition", "heldBy", "restsOn", "bears", "moves"],
  });
  expect(built.facts).toHaveLength(101);
  expect(built.facts.filter(({ subject }) => subject === "beacon.hammer")).toEqual([
    { subject: "beacon.hammer", fact: "bears", status: "proposed" },
    {
      subject: "beacon.hammer",
      fact: "condition",
      status: "proposed",
      value: "chipped at the claw",
    },
    { subject: "beacon.hammer", fact: "heldBy", status: "proposed" },
    { subject: "beacon.hammer", fact: "mass", status: "proposed", value: 3000 },
    { subject: "beacon.hammer", fact: "moves", status: "proposed" },
    { subject: "beacon.hammer", fact: "restsOn", status: "proposed" },
    { subject: "beacon.hammer", fact: "size", status: "proposed", value: "hand" },
  ]);
  expect(built.facts.filter((entry) => entry.value !== undefined)).toHaveLength(3);
  for (const again of [port, scripted().port]) {
    expect((await build(built.source, again)).artifact).toEqual(built.artifact);
  }
  expect(requests).toHaveLength(15);

  const recorded = built.source as typeof source;
  const edits: Record<string, Partial<PlainFactRecord>> = {
    "beacon.hammer mass": { status: "confirmed" },
    "beacon.hammer size": { status: "confirmed", value: "palm" },
    "beacon.hammer condition": { status: "sealed" },
    "beacon.hammer restsOn": { status: "confirmed", value: "the flagstones" },
    "beacon.hall light": { status: "confirmed", value: "bright" },
    "beacon.hall weather": { status: "confirmed", value: "dry and still" },
    "beacon.hall ground": { status: "sealed", value: "worn flagstones" },
    "beacon.gallery weather": { status: "confirmed", value: OTHER_ROOM },
  };
  recorded.manifest.facts = [
    ...built.facts.flatMap((entry) => [
      { ...entry, ...edits[`${entry.subject} ${entry.fact}`] },
      ...(entry.subject === "beacon.hammer" && entry.fact === "mass"
        ? [
            {
              subject: entry.subject,
              fact: "material",
              status: "confirmed",
              value: SECRET,
              secret: true,
            },
          ]
        : []),
    ]),
    { subject: "visitor", fact: "senses", status: "sealed", value: ["sight", "touch", "hearing"] },
    { subject: "visitor", fact: "strength", status: "confirmed", value: "strong" },
  ];
  const { port: counted, requests: none } = scripted();
  await build(recorded, counted);
  expect(none).toEqual([]);
});
it("builds a pack that says nothing new exactly as before", async () => {
  const source = await lighthouseSource((policy) => policy);
  const plain = await build(source);
  expect(plain.facts).toEqual([]);
  const recorded = plain.source as typeof source;
  expect(recorded.resources).toBe(source.resources);
  expect(Object.hasOwn(recorded.manifest, "facts")).toBe(false);
  expect(Object.hasOwn(source.manifest, "facts")).toBe(false);
  const { port, requests } = scripted();
  expect((await build(source, { ...port, budget: 0 })).artifact).toEqual(plain.artifact);
  expect(requests).toEqual([]);
});
it("asks again when the model would be asked about a renamed subject", async () => {
  const { port, requests } = scripted();
  await build(await lighthouseSource((policy) => policy), port);
  const renamed = await lighthouseSource((policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === "beacon.hammer" ? { ...item, name: "Mallet" } : item,
    ),
  }));
  const asked = requests.length;
  await build(renamed, port);
  expect(requests.slice(asked).map(({ subject, name }) => `${subject} ${name}`)).toEqual([
    "beacon.hammer Mallet",
  ]);
});

it("pack build asks the model the author configured, and nothing without one", async () => {
  const source = await lighthouseSource((policy) => policy);
  expect(buildPorts({}).factProposal).toBeUndefined();
  expect(() => buildPorts({ FACT_PROPOSAL_URL: "file:///model" })).toThrow(/http/);
  expect(() =>
    buildPorts({ FACT_PROPOSAL_URL: "https://m.example", FACT_PROPOSAL_BUDGET: "-1" }),
  ).toThrow(/nonnegative/);
  const sent: { url: string; body: { subject: string; name: string } }[] = [];
  const ports = buildPorts(
    { FACT_PROPOSAL_URL: "https://model.example/facts", FACT_PROPOSAL_BUDGET: "2" },
    async (url, init) => {
      sent.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ values: { size: "palm" } });
    },
  );
  const built = await buildWorldPack(source, ports);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  expect(sent.map(({ url }) => url)).toEqual(Array(2).fill("https://model.example/facts"));
  const asked = sent.map(({ body }) => body.subject);
  expect(
    built.value.facts
      .filter(({ fact, value }) => fact === "size" && value === "palm")
      .map(({ subject }) => subject),
  ).toEqual([...asked].sort());
});

it("the shipped pack build command asks the model FACT_PROPOSAL_URL names", async () => {
  const { manifest, resources } = await lighthouseSource((policy) => policy);
  const scratch = await temporaryDirectory();
  const pack = join(scratch.path, "pack");
  for (const [name, bytes] of Object.entries(resources)) {
    const file = join(pack, "resources", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
  const command = PACK_COMMANDS.get("pack build")!;
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    sent.push(url);
    return Response.json({ values: { size: "palm" } });
  });
  try {
    vi.stubEnv("FACT_PROPOSAL_URL", "file:///model");
    const refused = await command.run({ "--pack": pack, "--out": join(scratch.path, "bad") });
    expect(refused.refusal?.code).toBe("BAD_ENVIRONMENT");
    vi.stubEnv("FACT_PROPOSAL_URL", "https://model.example/facts");
    vi.stubEnv("FACT_PROPOSAL_BUDGET", "1");
    const built = await command.run({ "--pack": pack, "--out": join(scratch.path, "a") });
    expect(built.refusal).toBeNull();
    expect(sent).toEqual(["https://model.example/facts"]);
    const written = JSON.parse(await readFile(join(pack, "manifest.json"), "utf8"));
    expect(written.facts.filter(({ value }: PlainFactRecord) => value === "palm")).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await scratch.dispose();
  }
});
