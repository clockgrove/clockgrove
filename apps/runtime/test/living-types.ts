import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import ts from "typescript";
import { expect } from "vitest";
import type { LivingWorldClient } from "../../../packages/client/src/living-world.js";
// @ts-expect-error -- the repository's generation script has no declarations.
import { actionUnion } from "../../../scripts/living-actions.mjs";
import { guestFamilies } from "../src/guest-tools/listed-families.js";
import { lookedAct } from "../src/guest-tools/outcomes.js";

// Only names go into the compiler, including names within arrays. Never copy player text or ids.
function structure(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(structure);
  if (value === null || typeof value !== "object") return null;
  return Object.fromEntries(Object.entries(value).map(([name, child]) => [name, structure(child)]));
}

type InitialLook = Extract<Awaited<ReturnType<LivingWorldClient["look"]>>, { ok: true }>["value"];

export async function checkLivingTypes(client: Client, initial: InitialLook, ending: unknown) {
  // Exercise conditional guest projections even when this cave has no queue or damaged items.
  const settled = (value: unknown) =>
    lookedAct({ status: "committed", commandId: "id", act: "wait", value, events: [] }, false);
  const acts = [
    ending,
    settled({
      others: [{ personaId: "other", steppedOut: "out" }],
      clockChanges: [{ act: "wait", elapsedMs: "1" }],
      steppedOutBy: "other",
      found: [{ id: "key", name: "key" }],
      lightChanged: true,
      saved: true,
      waitingFor: ["other"],
      simulationTime: "1",
      restReason: "busy",
      made: "key",
      learned: ["fact"],
      elementOutcomes: ["fire"],
      fastening: "open",
      lost: { kind: "water", quantity: 1 },
      crossing: { spaceId: "hut" },
      skill: { test: "try", result: "fair", happens: true, words: "yes" },
      answer: { characterId: "other", outcome: "done" },
      signs: { worn: [], injured: false, ill: false, treated: false, dead: false },
      examined: { targetId: "key", name: "key", text: "brass", facts: [] },
      ruling: { changed: true, reason: "found" },
    }),
    settled({
      undone: { acts: 1, players: ["other"], kept: [] },
      waited: { simulationTime: "2", roused: { text: "awake" } },
      allowSkip: true,
    }),
  ];
  const { tools } = await client.listTools();
  const schema = tools.find((tool) => tool.name === "play_act")?.inputSchema.properties?.action as {
    oneOf: unknown[];
  };
  expect(schema.oneOf.length).toBeGreaterThan(0);
  const keys = guestFamilies.flatMap(({ look }) => Object.keys(look?.fields ?? {}));
  expect(keys).toContain("undo");
  const consumer = `
    import type {LivingWorldClient} from "../../../packages/client/src/living-world.js";
    import type {LivingScene} from "../src/visitor-look.js";
    declare const play: LivingWorldClient;
    const result = await play.look("token");
    if (!result.ok) throw new Error(result.reason);
    const envelope: (keyof typeof result.value)[] = ${JSON.stringify(Object.keys(initial))};
    const look = result.value.look;
    const keys: (keyof typeof look)[] = ${JSON.stringify([...keys, "holdChoices", ...Object.keys(initial.look)])};
    type Shape<T> = T extends readonly (infer U)[] ? Shape<U>[] :
      T extends object ? { [K in keyof T]?: Shape<T[K]> } : null;
    const observed: Shape<typeof look> = ${JSON.stringify(structure(initial.look))};
    const settled: Shape<typeof look.acts> = ${JSON.stringify(structure(acts))};
    type Item = NonNullable<typeof look.carried>[number];
    const allCarriedKeys: Exclude<keyof LivingScene["carried"][number],keyof Item> extends never ? true : false = true;
    const damage: string | undefined = look.carried?.[0]?.damageEventId;
    const score: number | undefined = look.acts?.[0]?.scoreChanges?.[0]?.worth;
    const kind: "visitor" | "inhabitant" = look.people[0]!.kind;
    const undo: string | undefined = look.undo?.undoId;
    const leader: string | undefined = look.leader?.id;
    const status: string | undefined = look.acts?.[0]?.status;
    const deadline: string | undefined = look.claims?.[0]?.lapsesAt;
    const sound: string | undefined = look.heard?.[0]?.sound;
    const light: "illuminated" | "dark" | "ambient" | undefined = look.light;
    type Registered = ${actionUnion(schema.oneOf)};
    type Action = NonNullable<Parameters<typeof play.act>[1]["action"]>;
    type Equal<A,B> = (<T>()=>T extends A ? 1 : 2) extends (<T>()=>T extends B ? 1 : 2) ? true : false;
    const same: Equal<Action,Registered> = true;
    play.act("token", {action:{kind:"go",exit:"mouth"}});
    // @ts-expect-error unknown kind
    play.act("token", {action:{kind:"goo",exit:"mouth"}});
    // @ts-expect-error missing exit
    play.act("token", {action:{kind:"go"}});
    // @ts-expect-error extra misspelled field
    play.act("token", {action:{kind:"go",exit:"mouth",exiit:"hut"}});
    // @ts-expect-error a form still needs the player's input
    play.act("token", {action:result.value.may!.inputs![0]!});
  `;
  const file = join(import.meta.dirname, "player.mts");
  const options: ts.CompilerOptions = {
    strict: true,
    skipLibCheck: true,
    types: [],
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
  };
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  host.readFile = (name) => (name === file ? consumer : read(name));
  const program = ts.createProgram([file], options, host);
  const source = program.getSourceFile(file);
  if (!source) throw new Error("Missing player example");
  const diagnostics = [
    ...program.getSyntacticDiagnostics(source),
    ...program.getSemanticDiagnostics(source),
  ];
  expect(ts.formatDiagnostics(diagnostics, host)).toBe("");
}
