# Clockgrove logo package

Mark: **The Living Rings**. A slice of tree with a friendly face is the clock: its rings stand for persistent history, a bare minute twig and a leafy hour branch for a world that keeps growing. It is drawn as a woodblock print: a bold dark green line, few inks, cut marks and wood grain. It belongs to one set of icons with the marks of the other Clockgrove repositories.

The Clockgrove name and this logo are the project's trademarks and are not covered by the repository's MIT license. Use them to refer to Clockgrove, not to brand a fork or derivative.

[word-budget]: # (61)

## Files

| File | Use |
| --- | --- |
| `master/clockgrove-mark-1024.png` | the mark, transparent, with its margin |
| `master/clockgrove-avatar-512.png` | the mark on a pale green square, for avatars and platforms that apply their own corner mask |
| `master/clockgrove-approved-original.png` | the first mark, no longer used, stored in Git LFS |
| `web/favicon.ico` | 16, 32 and 48 px favicon |
| `web/favicon-16.png`, `web/favicon-32.png`, `web/favicon-48.png` | PNG favicons |
| `web/apple-touch-icon.png` | 180 px |
| `web/icon-192.png`, `web/icon-512.png` | web-app manifest icons |

Every file except the first mark is an ordinary Git blob.

```html
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" type="image/png" href="/favicon-32.png" sizes="32x32">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
```

```json
{
  "icons": [
    {"src": "/icon-192.png", "sizes": "192x192", "type": "image/png"},
    {"src": "/icon-512.png", "sizes": "512x512", "type": "image/png"}
  ]
}
```

[word-budget]: # (137)

## Usage notes

- Use the transparent mark on light and dark backgrounds alike; use the pale green square where a platform wants a full square.
- Do not add clock numerals, robot or AI motifs, or gloss.
- Keep the woodblock look, the dark green outline, the irregular bark, the bare minute twig, the leafy hour branch and the face.
- Set the hands at two o'clock. Both raised, they read as angry eyebrows at small sizes.

[word-budget]: # (112)
