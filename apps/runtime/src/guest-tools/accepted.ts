import { type Fields, message } from "./schema.js";

/** A refusal shared play answers as the tool's error: the status, code and the world's own reason. */
export class SharedRefusal extends Error {
  constructor(
    readonly body: Fields,
    /** An issued credential for reporting only. Never include it in the public refusal. */
    readonly reportToken?: string,
  ) {
    super("shared play refused");
  }
}

/** A receipt failure must escape the fallback for unavailable world observations. */
export class ClaimCheckFailed extends Error {}

/** Only these refusals decide the request itself and can be kept as its answer. */
export function requestRefused(error: unknown): error is SharedRefusal {
  return error instanceof SharedRefusal && (error.body.status === 400 || error.body.status === 422);
}

/** An answer's body: its JSON, or its text when it is none. */
export async function parsed(response: Response): Promise<unknown> {
  const raw = await response.text();
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** The world's answer, or its refusal as the tool's. */
export async function accepted(response: Response): Promise<Fields> {
  const { ok, status } = response;
  const body = await parsed(response);
  const value = message(body);
  if (ok && value !== undefined) return value;
  throw new SharedRefusal({
    ok: false,
    status,
    error: value?.error ?? value?.code ?? body,
    ...(value?.error === "world-limit-reached" &&
      Array.isArray(value.worlds) && { private: true, worlds: value.worlds }),
    ...(typeof value?.category === "string" && { category: value.category }),
    ...(value?.reason !== undefined && { reason: value.reason }),
    ...(value?.error === "not-invited" && typeof value.why === "string" && { why: value.why }),
  });
}
