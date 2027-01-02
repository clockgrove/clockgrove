import { stripVTControlCharacters } from "node:util";

// Historical initdb writes this progress prompt without a newline. A concurrently written native
// record can finish that line. Only remove that exact prompt at the start of a physical record.
export function nativeParityTranscript(source) {
  return stripVTControlCharacters(source).replace(
    /^(@clockgrove\/runtime:test:long-run: )?running bootstrap script \.\.\. (?=native-owner |autonomous parity )/gmu,
    "$1",
  );
}
