import { array, exactKeys, literal, record } from "@clockgrove/contracts/client";

export type Decode<T> = (value: unknown, path: string) => T;
export type Fields = Record<string, Decode<unknown>>;
export type Decoded<F extends Fields> = { readonly [K in keyof F]: ReturnType<F[K]> };

/** An exact-object decoder factory whose decoders report paths from `root` when called without one. */
export function fieldsAt(root: string) {
  return function fields<R extends Fields, O extends Fields = Record<never, never>>(
    required: R,
    optional?: O,
  ) {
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
  return (v, p) => array(v, p, decode);
}
