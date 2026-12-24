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
      words[index] = (((words[index - 16]! + small0) | 0) + ((words[index - 7]! + small1) | 0)) | 0;
    }
    let a = state[0]!;
    let b = state[1]!;
    let c = state[2]!;
    let d = state[3]!;
    let e = state[4]!;
    let f = state[5]!;
    let g = state[6]!;
    let h = state[7]!;
    for (let index = 0; index < 64; index += 1) {
      const big1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const first =
        (((h + big1) | 0) + ((((e & f) ^ (~e & g)) + constants[index]!) | 0) + words[index]!) | 0;
      const big0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const second = (big0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + first) | 0;
      d = c;
      c = b;
      b = a;
      a = (first + second) | 0;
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
