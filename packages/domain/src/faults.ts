import { type Attempt, collector } from "@clockgrove/contracts";
import { DomainValidationError } from "./actor-process.js";

export { type Attempt, stopAtFirst } from "@clockgrove/contracts";

/** Reads the parts of a value each on its own, then refuses it with every fault, the first thrown. */
export const together = collector(DomainValidationError);

/** Refuses with all of `faults`, if there are any. */
export function refuse([first, ...others]: readonly DomainValidationError[]): void {
  if (first === undefined) return;
  first.also = others;
  throw first;
}

/** Notes a fault and reads on. */
export function note(attempt: Attempt, fault: DomainValidationError): void {
  attempt(() => refuse([fault]));
}

interface SchemaIssue {
  readonly path: readonly PropertyKey[];
}

/** Whether a schema refused a field, or an entry of its list: what depends on it is then not judged. */
export const refusedBy =
  (issues: readonly SchemaIssue[]) =>
  (field: string, index?: number): boolean =>
    issues.some(
      ({ path }) =>
        path[0] === field && (index === undefined || path.length === 1 || path[1] === index),
    );

/** A schema's path to a value, after the path of its root: `.field[0].name`. */
export const keyPath = (path: readonly PropertyKey[]): string =>
  path.map((key) => (typeof key === "number" ? `[${key}]` : `.${String(key)}`)).join("");
