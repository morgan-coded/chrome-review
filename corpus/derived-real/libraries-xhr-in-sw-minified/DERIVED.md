# derived-real-libraries-xhr-in-sw-minified

**Kind:** `derived_real`
**Base:** `GoogleChrome/chrome-extensions-samples` @ commit
`c4393862e164d74d1b6112ced19f2a2bbe26506c`, path
`functional-samples/libraries-xhr-in-sw/`.
**License:** Apache-2.0 (carried via the entry's own
[`LICENSE`](./LICENSE) file).
**Date added to corpus:** 2026-04-23 (regression coverage).

## Why this exists

The source-map coverage keeps the
shipped real-bundled entry `real-libraries-xhr-in-sw` is NOT minified
(218 lines, max line length 99, no `sourceMappingURL`), so the
source-map remapping path
not exercised end-to-end on a real upstream extension.

Rather than vendor a different upstream extension we have no way to
fetch from the upstream sample, we DERIVE a minified-with-source-map
version of the existing libraries-xhr-in-sw entry. The transformation
is reproducible and documented; the upstream Apache-2.0 source remains
verbatim.

## Exact transformation

Reproduced by `scripts/build-derived-bundled-fixture.mjs` (terser
`^5.31.0`, devDep). Pinned options:

```ts
await minify({ 'background.js': original }, {
  sourceMap: { filename: 'background.js', url: 'background.js.map' },
  compress: { passes: 1 },
  mangle: true,
  format: { comments: false },
});
```

Files produced under `dist/`:

| File                       | Source                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------- |
| `background.js`            | terser-minified `dist/background.js` from upstream libraries-xhr-in-sw at the pinned SHA. |
| `background.js.map`        | terser-emitted source map. Sources field patched to `['background.original.js']` so the analyzer's resolver finds the original on disk in this fixture. |
| `background.original.js`   | Verbatim copy of upstream `dist/background.js`. Renamed to make its role obvious (NOT a redistribution of upstream — same content under the same Apache-2.0 grant). |

All other files (`manifest.json`, `README.md`, `package.json`,
`rollup.config.mjs`, `sidepanel/`, `third_party/`) are byte-for-byte
copies of upstream and carry the upstream license headers.

## What this fixture exercises

End-to-end coverage of source-map remapping:
- The minified `dist/background.js` triggers `looksMinified`.
- The accompanying valid map with on-disk-resolvable sources is
  classified as `source_map_resolved` in `partiallyAnalyzedFiles`.
- The analyzer parses + walks the minified bundle and remaps every
  finding's `loc` back to `background.original.js` via
  `@jridgewell/trace-mapping`.
- Permissions detected from remapped evidence are NOT capped at
  MEDIUM — the cap is reserved for `source_map_missing` /
  `source_map_invalid` / `minified_no_source_map` per source-map regression.

## Reproducing

```sh
node scripts/build-derived-bundled-fixture.mjs
```

The script is idempotent. Re-run after upstream commit bumps to
regenerate the fixture artifacts.
