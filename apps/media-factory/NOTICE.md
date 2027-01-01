# Notice

The media factory decodes HEIC photos with [`libheif-js`](https://github.com/catdad-experiments/libheif-js)
1.23.7, loaded unmodified through `heic-decode` as its own module, so it can be replaced. libheif-js
packages [libheif](https://github.com/strukturag/libheif), whose source headers grant the GNU Lesser
General Public License "version 3 of the License, or (at your option) any later version"
([heif.h](https://github.com/strukturag/libheif/blob/master/libheif/heif.h)). Its licence text is in
[licenses/libheif-js-LICENSE.txt](licenses/libheif-js-LICENSE.txt).

Besides this optional app, the published `create-clockgrove` starter ships it, unmodified and as its own
replaceable package, in Assetgrove's `node_modules` (owner decision on #2110). No other package the
engine publishes contains it. The supply-chain scan takes it as a recorded exception for exactly `libheif-js@1.23.7` (`correctedLicenses` in
`scripts/supply-chain.mjs`); any other version fails the scan until someone reviews it again.

## Sound from Assetgrove's library

`@clockgrove/assetgrove-make` 1.8.4, the library the factory makes pictures and sound through, brings two
packages with LGPL parts. Each stays its own unmodified package in the factory's `node_modules`, loaded as
a module and replaceable, never bundled into Clockgrove's code. The published
`create-clockgrove` starter ships them the same way, in Assetgrove's `node_modules`, with their licence
texts (owner decision on #2110). The engine and the game clients don't depend on them.

- [`@audio/encode-mp3`](https://github.com/audiojs/encode/tree/main/packages/encode-mp3) 2.0.2
  declares `MIT AND LGPL-2.0-or-later AND Apache-2.0`. Its LGPL part is
  [LAME](https://lame.sourceforge.io/), compiled to WebAssembly, under the GNU Library General Public
  License "version 2 or (at your option) any later version" (lame.h); the factory takes it under the
  terms of version 3, as it does libheif-js. Its LAME licence text, as the package ships it, is in
  [licenses/audio-encode-mp3-LICENSE.lame.txt](licenses/audio-encode-mp3-LICENSE.lame.txt).
- [`mpg123-decoder`](https://github.com/eshaz/wasm-audio-decoders/tree/main/src/mpg123-decoder) 1.0.3
  declares MIT for its wrapper, but contains [mpg123](https://www.mpg123.de/) compiled to WebAssembly,
  whose source files say it is "free software under the terms of the LGPL 2.1" (the GNU Lesser General
  Public License, version 2.1). That text is in [licenses/mpg123-LICENSE.txt](licenses/mpg123-LICENSE.txt).

The supply-chain scan allows `LGPL-2.0-or-later` for this (owner decisions on #2064 for the factory and
#2110 for the starter, in `scripts/supply-chain.mjs`); no other licence was added for it. The starter's
approval covers `@audio/encode-mp3`, `libheif-js` and `mpg123-decoder` only, not LGPL packages in general.

## The radio play

The radio play writes its ready-made sounds as WAV with
[`wavefile`](https://github.com/rochars/wavefile) 11.0.0 (MIT), its own unmodified package in the
factory's `node_modules`.

## Picture lettering

The TrueType faces in `fonts/` ship under the SIL Open Font License 1.1.
Each has an adjacent copyright and licence file. The Expo Google Fonts
packages supply their 400Regular face and LICENSE_FONT. GNU Unifont
uses the OFL option in its embedded licence and the same OFL text.

- `@expo-google-fonts/literata@0.4.3`
- `@expo-google-fonts/noto-emoji@0.4.8`
- `@expo-google-fonts/noto-sans-adlam@0.4.1`
- `@expo-google-fonts/noto-sans-arabic@0.4.3`
- `@expo-google-fonts/noto-sans-armenian@0.4.2`
- `@expo-google-fonts/noto-sans-devanagari@0.4.2`
- `@expo-google-fonts/noto-sans-georgian@0.4.4`
- `@expo-google-fonts/noto-sans-gothic@0.4.1`
- `@expo-google-fonts/noto-sans-hebrew@0.4.1`
- `@expo-google-fonts/noto-sans-jp@0.4.4`
- `@expo-google-fonts/noto-sans-kr@0.4.4`
- `@expo-google-fonts/noto-sans-math@0.4.2`
- `@expo-google-fonts/noto-sans-sc@0.4.4`
- `@expo-google-fonts/noto-sans-thai@0.4.2`
- `@fontpkg/unifont@15.0.1`
