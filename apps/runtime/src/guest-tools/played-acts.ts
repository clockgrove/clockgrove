// The operations used by play_act, play_sequence and the player read tools.
import type { JsonSchemaType } from "@modelcontextprotocol/server";
import type { GuestToolContext } from "./registry.js";
import type { Fields } from "./schema.js";
import type { SharedPlay } from "./shared-play.js";

/** What a tool does, before what every shared answer adds. */
export type Run = (shared: SharedPlay, args: Fields, context: GuestToolContext) => Promise<Fields>;

/** An act a player may send as data: the fields it takes beside its `kind`, and what does it. */
export interface PlayedAct {
  readonly description?: string;
  readonly properties: Record<string, JsonSchemaType>;
  readonly optional: readonly string[];
  readonly run: Run;
}

const acts = new Map<string, PlayedAct>();
/** Every act `play_act` takes, by its `kind`. */
export const playedActs: ReadonlyMap<string, PlayedAct> = acts;
export function definePlayedAct(kind: string, act: PlayedAct) {
  if (acts.has(kind)) throw new Error(`Two acts are called ${kind}`);
  acts.set(kind, act);
}

const runs = new Map<string, Run>();
export const keepRun = (name: string, run: Run) => void runs.set(name, run);
/** What the tool `name` does, for another that does the same: it answers as that tool would. */
export function sharedRun(name: string): Run {
  const run = runs.get(name);
  if (run === undefined) throw new Error(`No tool is called ${name}`);
  return run;
}

/** Only the explicitly selected acts in play-sequence can be submitted in a batch. */
export const sequenceSteps = new Map<
  string,
  {
    schema: JsonSchemaType;
    run(context: GuestToolContext, args: Fields): Promise<Fields>;
  }
>();
