// A mixed-radix counter. Later menus may depend on every earlier answer,
// so rediscover the suffix on each run. Zero follows the ordinary world.
export class PlayBranches {
  readonly answers: number[] = [];
  readonly sizes: number[] = [];
  readonly sources: string[] = [];
  constructor(private readonly prefix: readonly number[] = []) {}

  pick = (source: string, size: number, ordinary = 0) => {
    if (size < 2) return ordinary;
    const answer = this.prefix[this.answers.length] ?? 0;
    this.sizes.push(size);
    this.answers.push(answer);
    this.sources.push(source);
    return (ordinary + answer) % size;
  };

  valid() {
    return this.prefix.length === this.answers.length &&
      this.answers.every((answer, i) => answer < this.sizes[i]!);
  }

  next() {
    for (let i = this.answers.length - 1; i >= 0; i--) {
      const n = this.answers[i]! + 1;
      if (n < this.sizes[i]!) return new PlayBranches([...this.answers.slice(0, i), n]);
    }
    return undefined;
  }
}
