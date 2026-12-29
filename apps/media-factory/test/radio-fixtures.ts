import { WaveFile } from "wavefile";
export function tone(seconds: number, hertz: number): Uint8Array {
  const samples = Float32Array.from(
    { length: Math.round(seconds * 24_000) },
    (_, i) => Math.sin((2 * Math.PI * hertz * i) / 24_000) * (0.5 + 0.4 * Math.sin(i / 900)),
  );
  const file = new WaveFile();
  file.fromScratch(1, 24_000, "32f", samples);
  return file.toBuffer();
}
export const RADIO = {
  narrator: "luna",
  voices: { Mara: "apollo" },
  inhabitant: "orion",
  visitor: "thalia",
  places: { "Cave mouth": { ambience: "wind", floor: "stone" }, "Dry hall": { floor: "wood" } },
  things: { cup: "glass", bone: "bone" },
  sounds: { "A low hum": "hum" },
};
