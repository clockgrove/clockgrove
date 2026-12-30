import {
  array,
  ContractDecodeError,
  exactKeys,
  literal,
  record,
} from "@clockgrove/contracts/client";

export type Decode<T> = (value: unknown, path: string) => T;
export type Fields = Record<string, Decode<unknown>>;
export type Decoded<F extends Fields> = { readonly [K in keyof F]: ReturnType<F[K]> };

/**
 * Two modules that import each other can run one before the other's decoders exist. A bundler hides
 * that, and only a value that needs the decoder would fail, so it is refused when the module loads.
 */
function defined(decode: unknown) {
  if (typeof decode !== "function") throw new TypeError("a decoder is used before it is defined");
}

/** An exact-object decoder factory whose decoders report paths from `root` when called without one. */
export function fieldsAt(root: string) {
  return function fields<R extends Fields, O extends Fields = Record<never, never>>(
    required: R,
    optional?: O,
  ) {
    for (const decode of Object.values({ ...required, ...optional })) defined(decode);
    return (input: unknown, path = root): Decoded<R> & Partial<Decoded<O>> => {
      const value = record(input, path);
      exactKeys(value, Object.keys(required), Object.keys(optional ?? {}), path);
      const result: Record<string, unknown> = {};
      for (const [key, decode] of Object.entries(required))
        result[key] = decode(value[key], `${path}.${key}`);
      if (optional)
        for (const [key, decode] of Object.entries(optional)) {
          if (key in value) result[key] = decode(value[key], `${path}.${key}`);
        }
      return result as Decoded<R> & Partial<Decoded<O>>;
    };
  };
}

export function choice<T extends string>(...choices: T[]): Decode<T> {
  return (v, p) => literal(v, choices, p);
}

export function list<T>(decode: Decode<T>): Decode<readonly T[]> {
  defined(decode);
  return (v, p) => array(v, p, decode);
}

export function yes(value: unknown, path: string): true {
  if (value !== true) throw new ContractDecodeError(path, "expected true");
  return true;
}

/**
 * A value whose `code` comes from a closed list, or a code newer than this client: kept as sent and
 * marked `unknownCode: true`. Narrow on `unknownCode` before an exhaustive switch over the known codes.
 */
export type Coded<D extends { readonly code: string }, T extends string> =
  | (D & { readonly code: T; readonly unknownCode?: never })
  | (D & { readonly unknownCode: true });

/** Decodes with `decode`, then marks a `code` outside `codes` unknown instead of refusing it. */
export function coded<D extends { readonly code: string }, T extends string>(
  decode: Decode<D>,
  ...codes: T[]
): Decode<Coded<D, T>> {
  const known = (value: D): value is D & { readonly code: T } =>
    (codes as readonly string[]).includes(value.code);
  return (v, p) => {
    const value = decode(v, p);
    return known(value) ? value : { ...value, unknownCode: true as const };
  };
}
