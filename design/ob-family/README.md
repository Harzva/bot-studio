# OpenBot OB 形态家族设计包

This is a standalone proposal pack for the OpenBot product mark. It does not replace `renderer/openbot-brand.js`, any existing renderer asset, the 32 Bot character set, or the installed app.

The `master` shape is the incumbent OB ligature copied exactly from `renderer/openbot-brand.js`: one linked outline with the O counter and two B counters as transparent negative space. `engineering`, `creative`, and `calm` keep the same linked structure and three counters while changing the outer silhouette itself:

- **Master / 原型** keeps the current rounded product mark.
- **Engineering / 方正** uses square shoulders, clearer corner transitions, and a more structural counter system.
- **Creative / 舒展** uses a wider soft asymmetric contour with varied curvature.
- **Calm / 紧凑** uses a narrower, taller silhouette with tightened counters.

The palette is deliberately separate from geometry. The six neutral color options are brand blue `#075BFF`, green `#087F5B`, amber `#B85C00`, purple `#6842C5`, coral `#C8454B`, and ink `#24262B`. Colors are appearance choices; they do not claim a Bot role, capability, health state, or permission. Use the first five on light or dark surfaces. Ink is for light surfaces; use reverse white `#FFFFFF` on dark surfaces.

## Files

- `manifest.json` is the format and provenance record. It includes the exact master path, shape notes, palette hex values, surface guidance, and all 24 combinations.
- `svg/` contains 24 stable `ob-<shape>-<color>.svg` assets plus one reverse-white asset per shape for the explicit dark-surface treatment. Every asset has a transparent background and one even-odd path.
- `preview.html` is a local, keyboard-operable specimen viewer. Select a shape, color, and light/dark surface; inspect the selected mark at 44, 32, 20, and 16 px; and compare the 4×6 specimen grid. It has no network calls or external fonts and honors `prefers-reduced-motion`.
- `specimen.html` is a clean Chinese 4×6 comparison sheet with larger marks for direct shape review.
- `screenshots/` holds the rendered overview, compact verification captures, and the large `specimen-sheet.png`.

Regenerate the SVG set and manifest with:

```sh
node design/ob-family/generate.mjs
```

Serve the folder locally for browser preview (the page uses relative asset URLs):

```sh
python3 -m http.server 4177 --directory design/ob-family
```

This pack is a design exploration only. Integration into the product requires a separate review of identity, migration compatibility, UI baselines, accessibility, and real Bot character usage.
