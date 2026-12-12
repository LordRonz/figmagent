# Figmagent

Figmagent is a local-only Figma plugin that turns the current selection into precise, platform-neutral context for an LLM. It produces a compact `FIGM/1` document, readable JSON, reference screenshots, SVG assets, and original raster images. `FIGM` means **Figma Implementation Graph Markup**; see the [FIGM/1 format guide](docs/FIGM-1.md).

It runs in Figma Design, Dev Mode, and Figma for VS Code. It has no backend, telemetry, account, or runtime dependency.

## Set up

Requirements: current Node.js/npm, Rust 1.78 or newer with the `wasm32-unknown-unknown` target, and the current Figma desktop app for local plugin registration. Rust is needed only to build the plugin; users receive the compiled Wasm inside the UI bundle.

1. Install and build:

   ```sh
   rustup target add wasm32-unknown-unknown
   npm install
   npm run check
   ```

2. In Figma desktop, choose **Plugins → Development → Import plugin from manifest…** and select this repository's `manifest.json`.
3. Select a layer or frame and run **Figmagent**. **Copy for AI** or **Copy JSON** prepares the selection and copies the result when it is ready. **Download handoff** creates a FIGM-and-assets ZIP; **Assets** exposes individual downloads.

Run `npm run dev` while editing the plugin sandbox. Re-run `npm run build` after UI or Rust changes, then use Figma's development-plugin reload.

## Output

Both text formats come from the same `figmagent.design-context/v1` model. The model captures the selected subtree's implementation-relevant geometry, layout, appearance, rich text, variables, styles, components, interactions, annotations, developer resources, and asset references.

`FIGM/1`—**Figma Implementation Graph Markup, version 1**—is an indentation-based, CSS-like format:

```text
FIGM/1 units=px
source document="Checkout" page="Mobile"
FRAME "Payment card" id="12:4" size=343x188 layoutMode="VERTICAL" itemSpacing=16 padding=24 fill=#FFFFFF cornerRadius=16
  TEXT "Title" id="12:5" size=295x24 position=24,24 text="Payment method" font="Inter"/600/20 lineHeight=24 bindings={"fills":["$Text/Primary"]}
variables:
  $Text/Primary id="VariableID:color" mode="Light" value=#1E1E1E
assets:
  "card-logo" vector node="12:9" size=40x24 file="assets/card-logo.svg"
```

Rules:

- Hierarchy is represented by two-space indentation.
- Strings use JSON escaping; dimensions use pixels; colors use `#RRGGBB` or `#RRGGBBAA`.
- Properties use deterministic ordering and familiar Figma/CSS terminology.
- Visual defaults and normalized API bookkeeping are omitted only from `FIGM/1`; JSON retains the canonical model. Equal padding uses `padding=n`, while rich-text `runs` contain only ranges that differ from the common `font` and `lineHeight`.
- Fixed children are marked `fixed=true`; clipped children are marked `clipped=partial|full`; prototype overflow, Auto Layout sizing, non-default constraints, and absolute positions remain explicit.
- Instance lines keep resolved component names, variants, and effective properties without repeating REST override bookkeeping already represented by the rendered subtree.
- Variable aliases are rendered as `$Collection/Variable` and defined once.
- Companion assets are referenced by stable IDs and downloaded separately to avoid spending LLM tokens on binary or SVG payloads.
- A handoff ZIP contains `design.figm` and only the retained companion files under `assets/`; it never contains the JSON representation.
- The output is never silently truncated. Large selections produce warnings.

## Handoff and changes

Use **Download handoff** when the receiving agent needs the FIGM file and its screenshots, vectors, or original raster files. The ZIP is created locally after every required asset exports successfully. Extraction warnings remain in `design.figm`; a failed asset export leaves no partial download and can be retried.

The plugin keeps the last completed archive in memory if it is at most 16 MiB. Repeat downloads reuse that archive until the plugin detects a design change or you change the selection, page, or export options.

Open **Assets** to copy or download individual companion assets. The panel loads 50 entries at a time. Use **Previous** and **Next** to browse larger sets. Where image clipboard access is available, **Copy** places a PNG image on the clipboard. In Figma desktop, choose **Select layer**: the plugin selects the asset’s source layer and closes. Press **⌘⇧C** (Mac) or **Ctrl+Shift+C** (Windows) to use Figma’s native **Copy as PNG**, then paste into your app. This copies the rendered layer, including crops and effects, rather than the original image bytes. A denied direct clipboard write also selects the layer for native copying. **Copy SVG** copies vector source code as text. **Download** preserves the original asset bytes. Copying never downloads an HTML page or requires a helper.

After a successful **Copy for AI** or **Download handoff**, **Copy changes** compares the current canonical selection with that one in-memory baseline. It reports additions, removals, property replacements, moves, child reordering, and complete current definition tables. The baseline is scoped to the page, selected roots, and export options; changing any of those requires a new full handoff. See the [FIGM delta format](docs/FIGM-delta.md) for replacement semantics and asset-change handling.

By default, hidden descendants and unused variants/modes are excluded. Advanced options can include hidden layers plus the complete variant and mode matrix for referenced components and variables. The plugin never scans or loads the full document.

## Layer names and sharing

**Export options → Omit layer names** removes node names from both FIGM and JSON, uses IDs for component/variant labels and asset filenames, and names handoff archives `handoff.zip`. IDs, hierarchy, visible text, geometry, and component properties remain intact. Names are omitted by default. Uncheck this option when meaningful labels would help implementation. Changing this option requires a new full handoff before copying changes.

This is **not anonymization**: document/page names, variable/style names, visible text, annotations, descriptions, developer resources, warnings, and asset contents may still contain internal information. Review exports and companion assets before sharing. Figmagent makes no uploads; pasting or uploading an export to an AI service shares it with that service.

`npm run benchmark` reports token savings from this option using `o200k_base`. Its small/medium/large fixtures are synthetic repetitions of one representative design, not a survey of real Figma files; savings depend on naming and design complexity. Current net savings (including ID-based component labels and asset filenames):

| Fixture | FIGM tokens saved | Pretty JSON tokens saved | Compact JSON tokens saved |
| --- | ---: | ---: | ---: |
| Small | 7 (1.3%) | 20 (1.3%) | 8 (0.9%) |
| Medium | 71 (3.7%) | 160 (2.8%) | 100 (3.1%) |
| Large | 311 (4.4%) | 685 (3.2%) | 445 (3.7%) |

These fixtures do not support the claim that layer names make up most of the JSON.

## Development

```sh
npm run typecheck   # strict TypeScript check
npm test            # serializers, snapshots, assets, and Wasm parity checks
npm run benchmark   # o200k_base token comparison
npm run benchmark:performance # ZIP/checksum timings, including copies into Wasm
npm run benchmark:copy # FIGM formatting
npm run benchmark:handoff # extraction through ZIP for repeated icons, with mocked Figma exports
npm run benchmark:plugin # selection, text copy, handoff and repeat download with a mock host
npm run benchmark:logic # 2k/10k/20k-layer CPU benchmarks, including Wasm copies
npm run test:rust    # Rust checksum and snapshot hash checks
npm run build       # dist/code.js and dist/ui.html
npm run lint        # Biome linting
npm run format      # Biome formatting
npm run check       # lint, format check, typecheck, tests, and production build
```

`benchmark:plugin` reports medians of five runs after warmup. Each run selects a new revision, runs Copy for AI or Copy JSON, then downloads the handoff twice. The benchmark includes structured cloning of plugin responses, UI element creation counts, and ZIP generation. It mocks Figma exports, the DOM, clipboard access, and download clicks. It excludes real rendering and disk writes.

`npm run benchmark` enforces at least 60% median token savings against pretty JSON, rejects `FIGM/1` if it becomes materially larger than compact JSON, and asserts that core implementation signals survive compaction. Current representative fixtures cover Auto Layout, absolute geometry, mixed rich text, gradients, effects, variables, instances, variants, hidden content, interactions, escaping, warnings, and assets.

Handoff ZIP checksums and snapshot hashing run in a small Rust/Wasm module embedded in `dist/ui.html`. Initialization starts when context generation or a handoff is requested, alongside Figma API work. Until Wasm is ready, or if initialization fails, snapshots use JavaScript; ZIP packaging waits for initialization and falls back on failure. Snapshot hashing reuses already serialized JSON and preserves existing snapshot IDs. Change comparison reuses those IDs and tracks affected ancestors instead of repeatedly scanning the whole tree for every asset. No network fetch is required. See [Rust/Wasm performance and scope](docs/rust-wasm.md) for measurements and the boundary imposed by Figma's plugin runtime.

Initial **Copy for AI** assigns stable raster `.bin` filenames without reading image bytes. Individual asset downloads keep those names so copied references stay valid. **Download handoff** detects formats while exporting, then updates the ZIP filenames and `design.figm` together. Developer links are read once per selected subtree alongside the REST export, with a three-second timeout and an explicit warning when unavailable. `benchmark:copy` measures formatting only; real desktop measurements are recorded in the performance document.

## Boundaries

- Complex vectors and raster pixels are companion assets, not inline prompt content.
- Remote variables/components are included when Figma exposes the referenced definition; inaccessible definitions are reported as warnings.
- The plugin describes design intent and current rendered state. It does not reproduce Figma's private `.fig` storage format or generate framework-specific code.
- FigJam, Slides, Buzz, cloud sync, and direct LLM API calls are intentionally out of scope.

The implementation follows Figma's current [Plugin API](https://developers.figma.com/docs/plugins/), [dynamic page loading](https://developers.figma.com/docs/plugins/migrating-to-dynamic-loading/), and [Dev Mode](https://developers.figma.com/docs/plugins/working-in-dev-mode/) requirements.
