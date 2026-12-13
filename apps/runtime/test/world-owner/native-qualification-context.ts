import { AsyncLocalStorage } from "node:async_hooks";

/** Explicit lifecycle for the standalone native qualification host, separate from a test runner. */
export const nativeQualificationContext = new AsyncLocalStorage<{
  readonly file: string;
  readonly run: string;
  readonly fixture?: unknown;
}>();
