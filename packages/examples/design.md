# emap examples design

Design and runtime rules for `packages/examples`. The gallery helps developers locate an example, run it in a full viewport, adjust controls, and inspect formatted source code.

## Visual system

- **Style:** Minimal application screens with emap neutral surfaces and restrained green accent.
- **Typography:** System sans for UI; Geist Mono for code and API identifiers.
- **Navigation:** Example links on the left, category filters above the gallery, page contents on the right (category selector on narrow screens).
- **Layout:** Centered at 1440px max width. The running map retains its dimensions when switching detail tabs or collapsing controls.

## UI rules

- Consume colors, typography, and spacing exclusively from [tokens.css](src/tokens.css).
- Default catalog layout is a two-column card grid with a compact list toggle; cards display real map captures, never placeholder drawings.
- Render source code in a dedicated tab view with keyboard-accessible file tabs. Format with Prettier and highlight with Shiki at build time only—keep both out of browser bundles and load source files on demand.
- Split inline JS, CSS, and full HTML, and include imported local TypeScript modules with paths, line numbers, copy action, and GitHub source link.
- Omit redundant guide tabs, parameter tables, and repeated prose.
- Host native controls in a modeless panel over the map, expanded by default, with "收起" in the header and "展开操作" on the map. Honor `parameters=closed` and `parameters=open` URL parameters without resizing the map.
- Dock controls top-right on desktop; bottom-right on phones at ≤ 50% map height so navigation controls stay accessible above.
- Align the renderer toolbar with the map frame and keep controls inside it.
- Omit persistent status footers; show loading/error banners on the map only while active, preserving accessible status announcements.
- Keep focus rings, contrast, reduced-motion handling, and URL-backed filter/tab state intact.

## Shared rendering parameters

- Default backend is WebGL2. Canonical `renderer` query values are `canvas2d`, `webgl2`, and `webgpu`, overriding legacy `gpu` parameters.
- Switching backends updates the toolbar, URL, and local example links while preserving explicit choices across reloads and catalog navigation. Camera, data, and editing state remain per-example.
- GPU-only examples (`luma-25d`, `luma-vertex-editing`) disable the Canvas2D button; navigating to them from a Canvas2D page switches to WebGL2.
- Native examples must use `getExamplePixelRatio()` for DPR scaling without custom DPR caps.
- Vector and numeric raster WebGPU devices request the `core` profile with `high-performance` adapter preference.
- Native vector examples draw full-detail geometry with snapshot navigation enabled (`pointLod=on` enables the 3 CSS px point grid; `nav=off` disables snapshots).
- Raster examples initialize with nearest sampling, automatic stretch, and full opacity.

## Stylesheet exports

- [tokens.css](src/tokens.css): color, type, spacing, and size tokens.
- [base.css](src/base.css): base browser and accessibility rules.
- [styles.css](src/styles.css): catalog layout.
- [example-presentation.css](src/example-presentation.css): live example pages.

## Preview captures

Each catalog entry ships a real WebGL2 capture (DPR 1, fixed viewport, public starter data) at `public/previews/<example-id>.jpg`, preserving nested directory structure. Captures close operation panels beforehand and reject blank maps or failed operations (`plugin-installation` captures its active runtime inspector). `captures.json` tracks route, dimensions, pixel checks, and image hash.

Build, serve, and refresh captures:

```bash
pnpm run examples:build
pnpm --filter @mapseekai/emap-examples exec vite preview --host 127.0.0.1 --port 4187 --strictPort
pnpm run examples:previews
```

Flags: `--only <example-id>`, `--missing`, `--base-url`, `--executable-path`, `--software`. `pnpm run examples:check` verifies every catalog entry ships its preview image.
