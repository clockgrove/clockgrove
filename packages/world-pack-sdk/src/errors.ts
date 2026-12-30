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
    /** Further faults found in the same record. */
    readonly also: readonly WorldPackIssue[] = [],
  ) {
    super(message);
    this.name = "WorldPackError";
  }
}

export function fail(code: string, path: string, message: string): never {
  throw new WorldPackError(code, path, message);
}

/** Refuses with every fault of a decoder's error, each given its code and its path in the pack. */
export function refuseEach<F extends { readonly also: readonly F[] }>(
  error: F,
  issues: (fault: F) => WorldPackIssue | readonly WorldPackIssue[],
): never {
  const [first, ...also] = [error, ...error.also].flatMap(issues);
  throw new WorldPackError(first!.code, first!.path, first!.message, also);
}

export type Report = (code: string, path: string, message: string) => void;

function reportAll(report: Report, { code, path, message, also }: WorldPackError) {
  report(code, path, message);
  for (const issue of also) report(issue.code, issue.path, issue.message);
}

/** A failed read stops checks that need its value. Independent groups still run. */
export function checkGroup<T>(report: Report, read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof WorldPackError)) throw error;
    reportAll(report, error);
    return undefined;
  }
}

type Attempt = <T>(read: () => T) => T | undefined;
/** A record whose fields may each be left unread. */
type Partly<T> = { [Key in keyof T]: T[Key] | undefined };

/**
 * Reads a record's parts each on its own with `attempt`, then refuses it with every fault at once:
 * nothing with a part left unread gets out.
 */
export function readTogether<T>(read: (attempt: Attempt, report: Report) => Partly<T>): T {
  const issues: WorldPackIssue[] = [];
  const report: Report = (code, path, message) => issues.push({ code, path, message });
  const attempt: Attempt = (part) => checkGroup(report, part);
  const value = attempt(() => read(attempt, report));
  const [first, ...also] = issues;
  if (first) throw new WorldPackError(first.code, first.path, first.message, also);
  return value as T;
}

/** Reads every item, then refuses the list with the faults of all of them. */
export function readEach<T>(
  items: readonly unknown[],
  read: (item: unknown, index: number) => T,
): T[] {
  return readTogether<T[]>((_, report) => readAll(report, items, read));
}

/** Reads every item before the last fault among them stops whatever needs the whole list. */
export function readAll<T>(
  report: Report,
  items: readonly unknown[],
  read: (item: unknown, index: number) => T,
): T[] {
  let failed: WorldPackError | undefined;
  const all: T[] = [];
  items.forEach((item, index) => {
    try {
      all.push(read(item, index));
    } catch (error) {
      if (!(error instanceof WorldPackError)) throw error;
      reportAll(report, error);
      failed = error;
    }
  });
  if (failed) throw failed;
  return all;
}

const faulty = new WeakSet<object>();
/** Marks an entry kept after a fault, so that what refers to it is not blamed as well. */
export function markFaulty(entry: object) {
  faulty.add(entry);
}
export const isFaulty = (entry: object | undefined) => entry !== undefined && faulty.has(entry);

const unreadFields = new WeakMap<object, Map<string, unknown>>();
/** What a policy or game says in the fields that could not be read: their absence is no fault. */
export function unreadIn(policy: object): Map<string, unknown> {
  let fields = unreadFields.get(policy);
  if (!fields) unreadFields.set(policy, (fields = new Map()));
  return fields;
}

export type KnownIds = Pick<ReadonlySet<string>, "has">;
/** The ids an unread list gives its entries, or any at all where it is no list. */
export function writtenIds(value: unknown): KnownIds {
  if (!Array.isArray(value)) return { has: () => true };
  return new Set(value.map((entry: { id?: string } | null) => entry?.id ?? ""));
}
/** The ids a policy's field declares, with those it gives when it could not be read. */
export function knownIds(
  policy: object,
  field: string,
  entries: readonly { readonly id: string }[] | undefined,
): KnownIds {
  const unread = unreadIn(policy);
  return unread.has(field) ? writtenIds(unread.get(field)) : new Set(entries?.map(({ id }) => id));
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

/** Reads every entry on its own, keeps the author's indices and marks each entry with a fault. */
export function readEntries<T extends object>(
  report: Report,
  items: readonly unknown[],
  read: (item: unknown, index: number, report: Report) => T,
): T[] {
  return readableEntries(
    items.map((item, index) => {
      let sound = true;
      const note: Report = (code, path, message) => {
        sound = false;
        report(code, path, message);
      };
      const entry = checkGroup(note, () => read(item, index, note));
      if (entry && !sound) markFaulty(entry);
      return entry;
    }),
  );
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

  private readonly missing: string[] = [];

  readonly report: Report = (code, path, message) => {
    // Reading on past a missing field finds nothing more to say of it.
    if (this.missing.some((at) => path === at || path.startsWith(at + "."))) return;
    if (code === "MISSING_FIELD") this.missing.push(path);
    const field = this.fields.get(path);
    if (field) field.messages.add(message);
    else this.fields.set(path, { code, messages: new Set([message]) });
  };

  rethrow(error: unknown): never {
    if (error instanceof WorldPackError && (this.fields.size || error.also.length))
      reportAll(this.report, error);
    this.refuseIfAny();
    throw error;
  }

  refuseIfAny() {
    const issues = [...this.fields].map(([path, { code, messages }]) => ({
      path,
      code,
      message: [...messages].join(". "),
    }));
    this.fields.clear();
    this.missing.length = 0;
    const first = issues[0];
    if (!first) return;
    const message =
      issues.length === 1
        ? first.message
        : issues.map((issue) => issue.path + ": " + issue.message).join("\n");
    fail(first.code, first.path, message);
  }
}
