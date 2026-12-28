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

/** A failed read stops checks that need its value. Independent groups still run. */
export function checkGroup<T>(
  report: (code: string, path: string, message: string) => void,
  read: () => T,
): T | undefined {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof WorldPackError)) throw error;
    report(error.code, error.path, error.message);
    return undefined;
  }
}

// Keep the author's indices when a malformed entry is omitted from later checks.
const sourceIndices = new WeakMap<object, number>();

export function readableEntries<T extends object>(entries: (T | undefined)[]): T[] {
  let skipped = false;
  return entries.filter((entry, index): entry is T => {
    if (!entry) {
      skipped = true;
      return false;
    }
    if (skipped) sourceIndices.set(entry, index);
    return true;
  });
}

export function forEachEntry<T extends object>(
  entries: readonly T[] | undefined,
  check: (entry: T, index: number) => void,
) {
  entries?.forEach((entry, index) => check(entry, sourceIndices.get(entry) ?? index));
}

/** Report each field once. Keep the first path for callers and show the whole
 * list in the message, which also travels through the CLI refusal envelope. */
export class PolicyConflicts {
  private readonly fields = new Map<string, { code: string; messages: Set<string> }>();

  readonly report = (code: string, path: string, message: string) => {
    const field = this.fields.get(path);
    if (field) field.messages.add(message);
    else this.fields.set(path, { code, messages: new Set([message]) });
  };

  rethrow(error: unknown): never {
    if (this.fields.size) {
      if (error instanceof WorldPackError) this.report(error.code, error.path, error.message);
      this.refuseIfAny();
    }
    throw error;
  }

  refuseIfAny() {
    const issues = [...this.fields].map(([path, { code, messages }]) => ({
      path,
      code,
      message: [...messages].join(". "),
    }));
    this.fields.clear();
    const first = issues[0];
    if (!first) return;
    const message =
      issues.length === 1
        ? first.message
        : issues.map((issue) => issue.path + ": " + issue.message).join("\n");
    fail(first.code, first.path, message);
  }
}
