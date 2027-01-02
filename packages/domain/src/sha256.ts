// package-export: *

/** Exact integer k-th root (floor) of a non-negative bigint, by binary search. */
function integerRoot(value: bigint, degree: bigint): bigint {
  let low = 0n;
  let high = 1n << (BigInt(value.toString(2).length) / degree + 1n);
  while (low < high) {
    const middle = (low + high + 1n) >> 1n;
    if (middle ** degree <= value) low = middle;
    else high = middle - 1n;
  }
  return low;
}

function firstPrimes(count: number): number[] {
  const primes: number[] = [];
  for (let candidate = 2; primes.length < count; candidate += 1) {
    if (primes.every((prime) => candidate % prime !== 0)) primes.push(candidate);
  }
  return primes;
}

const PRIMES = firstPrimes(64);
/** Fractional parts of the cube roots of the first 64 primes (FIPS 180-4), computed exactly. */
const ROUND_CONSTANTS = Int32Array.from(PRIMES, (prime) =>
  Number(BigInt.asIntN(32, integerRoot(BigInt(prime) << 96n, 3n))),
);
/** Fractional parts of the square roots of the first 8 primes (FIPS 180-4), computed exactly. */
const INITIAL_STATE = Int32Array.from(PRIMES.slice(0, 8), (prime) =>
  Number(BigInt.asIntN(32, integerRoot(BigInt(prime) << 64n, 2n))),
);

const WORDS = new Int32Array(64);
const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));

/** Pure SHA-256 of the bytes as 64 lowercase hex characters; no ambient crypto is used. */
export function sha256Hex(bytes: Uint8Array): string {
  const length = bytes.length;
  // Whole blocks are read in place; the rest is copied with its padding.
  const whole = length - (length % 64);
  const tail = new Uint8Array(length % 64 < 56 ? 64 : 128);
  tail.set(whole === 0 ? bytes : bytes.subarray(whole));
  tail[length - whole] = 0x80;
  const view = new DataView(tail.buffer);
  view.setUint32(tail.length - 8, Math.floor(length / 0x20000000));
  view.setUint32(tail.length - 4, (length << 3) >>> 0);
  const state = Int32Array.from(INITIAL_STATE);
  digestBlocks(state, bytes, whole);
  digestBlocks(state, tail, tail.length);
  let hex = "";
  for (let index = 0; index < 8; index += 1) {
    const word = state[index]!;
    hex +=
      HEX[word >>> 24]! + HEX[(word >>> 16) & 255]! + HEX[(word >>> 8) & 255]! + HEX[word & 255]!;
  }
  return hex;
}

function digestBlocks(state: Int32Array, bytes: Uint8Array, end: number): void {
  const words = WORDS;
  const constants = ROUND_CONSTANTS;
  for (let offset = 0; offset < end; offset += 64) {
    for (let index = 0, at = offset; index < 16; index += 1, at += 4)
      words[index] =
        (bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!;
    for (let index = 16; index < 64; index += 1) {
      const a = words[index - 15]!;
      const b = words[index - 2]!;
      const small0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const small1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      words[index] = (small0 + small1 + words[index - 16]! + words[index - 7]!) | 0;
    }
    let a = state[0]!;
    let b = state[1]!;
    let c = state[2]!;
    let d = state[3]!;
    let e = state[4]!;
    let f = state[5]!;
    let g = state[6]!;
    let h = state[7]!;
    // Four rounds a turn: each names the working variables one place on instead of moving all eight.
    for (let index = 0; index < 64; index += 4) {
      h = (h + big1(e) + (g ^ (e & (f ^ g))) + constants[index]! + words[index]!) | 0;
      d = (d + h) | 0;
      h = (h + big0(a) + ((a & b) | (c & (a | b)))) | 0;
      g = (g + big1(d) + (f ^ (d & (e ^ f))) + constants[index + 1]! + words[index + 1]!) | 0;
      c = (c + g) | 0;
      g = (g + big0(h) + ((h & a) | (b & (h | a)))) | 0;
      f = (f + big1(c) + (e ^ (c & (d ^ e))) + constants[index + 2]! + words[index + 2]!) | 0;
      b = (b + f) | 0;
      f = (f + big0(g) + ((g & h) | (a & (g | h)))) | 0;
      e = (e + big1(b) + (d ^ (b & (c ^ d))) + constants[index + 3]! + words[index + 3]!) | 0;
      a = (a + e) | 0;
      e = (e + big0(f) + ((f & g) | (h & (f | g)))) | 0;
      const a4 = a;
      const b4 = b;
      const c4 = c;
      const d4 = d;
      a = e;
      b = f;
      c = g;
      d = h;
      e = a4;
      f = b4;
      g = c4;
      h = d4;
    }
    state[0] = state[0]! + a;
    state[1] = state[1]! + b;
    state[2] = state[2]! + c;
    state[3] = state[3]! + d;
    state[4] = state[4]! + e;
    state[5] = state[5]! + f;
    state[6] = state[6]! + g;
    state[7] = state[7]! + h;
  }
}

function big0(a: number): number {
  return ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
}

function big1(e: number): number {
  return ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
}
