import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import ts from "typescript";
import { expect } from "vitest";
import type { LivingWorldClient } from "../../../packages/client/src/living-world.js";
import { livingAnswers } from "../../../packages/contracts/src/living-play.js";
// @ts-expect-error -- the repository's generation script has no declarations.
import { actionUnion } from "../../../scripts/living-actions.mjs";
import "../src/guest-tools/index.js";
import { guestFamilies } from "../src/guest-tools/listed-families.js";
import { lookedAct } from "../src/guest-tools/outcomes.js";
import { actSchemas } from "../src/guest-tools/play-07-act.js";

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
  // Only a trusted program is offered `guest`, so an ordinary app's schema leaves it out.
  const inputs = tools
    .filter(({ name }) => Object.hasOwn(livingAnswers, name))
    .map(({ name, inputSchema }) => {
      // The old engine's `gameId` on news and passes goes with it.
      const fields = Object.keys(inputSchema.properties ?? {}).filter(
        (field) => field !== "gameId" || !["news", "make_pass"].includes(name),
      );
      if (["play_start", "play_join", "play_worlds"].includes(name)) fields.push("guest");
      // This world has no painter, so it lists no comic.
      if (name === "play_why") fields.push("strip");
      return `${name}: ${fields.map((field) => JSON.stringify(field)).join("|")}`;
    });
  expect(inputs.length).toBe(Object.keys(livingAnswers).length);
  const media = tools.find(({ name }) => name === "play_look")?.inputSchema.properties
    ?.turnMedia as { enum: string[] };
  const schema = tools.find((tool) => tool.name === "play_act")?.inputSchema.properties?.action as {
    oneOf: unknown[];
  };
  expect(schema.oneOf.length).toBeGreaterThan(0);
  const keys = guestFamilies.flatMap(({ look }) => Object.keys(look?.fields ?? {}));
  expect(keys).toContain("undo");
  const consumer = `
    import type {LivingWorldClient} from "../../../packages/client/src/living-world.js";
    import type {LivingInputs,LivingTurnMedia} from "../../../packages/contracts/src/living-play.js";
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
    type Registered = ${actionUnion(actSchemas)};
    // A world lists only the acts it can take.
    type Listed = ${actionUnion(schema.oneOf)};
    type Action = NonNullable<Parameters<typeof play.act>[1]["action"]>;
    type Equal<A,B> = (<T>()=>T extends A ? 1 : 2) extends (<T>()=>T extends B ? 1 : 2) ? true : false;
    const same: Equal<Action,Registered> = true;
    const listed: Listed extends Action ? true : false = true;
    const fields: Equal<{[K in keyof LivingInputs]: keyof LivingInputs[K]}, {${inputs.join(";")}}> = true;
    const shown: Equal<Exclude<LivingTurnMedia, "painting"|"strip">, ${media.enum.map((one) => JSON.stringify(one)).join("|")}> = true;
    play.act("token", {words:"Climb down.",confirm:"warned",turnMedia:"painting",presents:"pictures"});
    // @ts-expect-error an action holds its own confirm
    play.act("token", {action:{kind:"wait"},confirm:"warned"});
    play.start({guest:"ada"});
    play.join({guest:"ada",worldName:"home"});
    const clip = await play.look("token", {clip:"radio-1",presents:"sound"});
    if (clip.ok) { const id: string | undefined = clip.value.clip; const sound = clip.content?.[0]?.data; }
    play.hear("token", {sessionId:"talk",sequence:1,source:0,presents:"sound"});
    // @ts-expect-error a stretch of a game needs its character and times
    play.hear("token", {gameId:"g"});
    const games = await play.games("token");
    if (games.ok) {
      const {playing,ended,invitations,mayStart,over} = games.value;
      const next: boolean | undefined = playing[0]?.turn?.player?.you;
      const rule: string | undefined = playing[0]?.endsWhen[0]?.when?.is;
      const belief: boolean | null | undefined = ended[0]?.knowledge?.characters[0]?.facts[0]?.truth;
      const seats: number | undefined = mayStart[0]?.players.max;
      const from: string | undefined = invitations[0]?.players[0]?.name ?? over ?? undefined;
    }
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
