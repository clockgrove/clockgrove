export interface Act {
  readonly kind: string;
  readonly says: string;
  readonly terms: Readonly<Record<string, string | number>>;
}
export interface Step {
  readonly time: bigint;
  readonly place?: { readonly name: string; readonly description: string };
  readonly acts: readonly Act[];
  readonly messages: readonly string[];
  readonly score: number;
  readonly points: readonly { id: string; worth: number; says: string }[];
  readonly ending?: { id: string; name: string; says: string; result: string; how?: string };
  readonly decisions: readonly {
    resident: string;
    point: string;
    choice: string;
    source: "script" | "fallback";
  }[];
  readonly refusal?: { code: string; reason: string };
}
export interface Options {
  readonly game?: string;
  /** Decision point id to choice id or label. */
  readonly choices?: Readonly<Record<string, string>>;
}
export interface Game {
  readonly current: Step;
  act(input: Act | string, choices?: Options["choices"]): Promise<Step>;
  undo(): Promise<Step>;
  startOver(): Step;
}
export declare function play(directory: string, options?: Options): Promise<Game>;
