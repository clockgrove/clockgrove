/**
 * WebCrypto takes only ArrayBuffer-backed bytes. Bytes from Postgres, R2 or a caller are typed as possibly backed by
 * a SharedArrayBuffer, so this returns them as they are when their buffer is an ArrayBuffer and copies them otherwise.
 */
export function arrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
}
