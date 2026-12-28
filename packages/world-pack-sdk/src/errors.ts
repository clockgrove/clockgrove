/** Stable machine code plus the source path that caused a refusal. */
export interface WorldPackIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export class WorldPackError extends Error {
  constructor(
    readonly code: string,
    readonly path: string,
    message: string,
  ) {
    super(message);
    this.name = "WorldPackError";
  }
}

export function fail(code: string, path: string, message: string): never {
  throw new WorldPackError(code, path, message);
}

/** Report each field once. Keep the first path for callers and show the whole
 * list in the message, which also travels through the CLI refusal envelope. */
export class PolicyConflicts {
  private readonly fields = new Map<string, WorldPackIssue>();

  readonly report = (code: string, path: string, message: string) => {
    const prior = this.fields.get(path);
    this.fields.set(path, {
      code,
      path,
      message: prior ? prior.message + ". " + message : message,
    });
  };

  refuseIfAny() {
    const issues = [...this.fields.values()];
    const first = issues[0];
    if (!first) return;
    const message =
      issues.length === 1
        ? first.message
        : issues.map((issue) => issue.path + ": " + issue.message).join("\n");
    fail(first.code, first.path, message);
  }
}
