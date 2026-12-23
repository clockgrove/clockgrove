# Notice

The media desk decodes HEIC photos with [`libheif-js`](https://github.com/catdad-experiments/libheif-js)
1.23.7, loaded unmodified through `heic-decode` as its own module, so it can be replaced. libheif-js
packages [libheif](https://github.com/strukturag/libheif), whose source headers grant the GNU Lesser
General Public License "version 3 of the License, or (at your option) any later version"
([heif.h](https://github.com/strukturag/libheif/blob/master/libheif/heif.h)). Its licence text is in
[licenses/libheif-js-LICENSE.txt](licenses/libheif-js-LICENSE.txt).

Only this optional app depends on it. No package the engine publishes contains it. The supply-chain
scan takes it as a recorded exception for exactly `libheif-js@1.23.7` (`correctedLicenses` in
`scripts/supply-chain.mjs`); any other version fails the scan until someone reviews it again.
