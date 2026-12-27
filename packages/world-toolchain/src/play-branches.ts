// A mixed-radix counter. Later menus may depend on every earlier answer,
// so rediscover the suffix on each run. Zero follows the ordinary world.
export class PlayBranches {
  readonly answers: number[] = [];
  readonly sizes: number[] = [];
  readonly sources: string[] = [];
  constructor(private readonly prefix: readonly number[] = []) {}

  private readonly trials = new Map<string, number>();
  pick = (source: string, size: number, ordinary = 0, key?: string) => {
    if (size < 2) return ordinary;
    const trial = key === undefined ? undefined : JSON.stringify([source, key, size, ordinary]);
    const known = trial && this.trials.get(trial);
    if (typeof known === "number") return known;
    const answer = this.prefix[this.answers.length] ?? 0;
    this.sizes.push(size);
    this.answers.push(answer);
    this.sources.push(source);
    const selected = (ordinary + answer) % size;
    if (trial) this.trials.set(trial, selected);
    return selected;
  };

  valid() {
    return (
      this.prefix.length === this.answers.length &&
      this.answers.every((answer, i) => answer < this.sizes[i]!)
    );
  }

  next() {
    for (let i = this.answers.length - 1; i >= 0; i--) {
      const n = this.answers[i]! + 1;
      if (n < this.sizes[i]!) return new PlayBranches([...this.answers.slice(0, i), n]);
    }
    return undefined;
  }
}
