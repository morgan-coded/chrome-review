#!/usr/bin/env node
/**
 * regression coverage: build the derived-real bundled
 * corpus fixture by minifying the existing real-libraries-xhr-in-sw
 * service worker via terser, emitting both a minified bundle and an
 * accompanying source map. The fixture mirrors a realistic webpack /
 * vite output: one big minified file plus a sibling .map.
 *
 * Why a derived_real entry:
 *   - libraries-xhr-in-sw is already vendored from upstream
 *     (Apache-2.0). The unminified rolled-up bundle is what upstream
 *     ships; minified-with-map output isn't in the upstream tree.
 *   - Per CORPUS.md, derived_real is the right kind for canonical
 *     shapes that don't occur naturally in any curated sample.
 *   - The transformation is reproducible: this script runs terser with
 *     pinned options, writes the artifacts, and the DERIVED.md
 *     documents the exact tool + options used.
 *
 * Usage:  node scripts/build-derived-bundled-fixture.mjs
 *
 * Idempotent: re-running overwrites the artifacts in
 * corpus/derived-real/libraries-xhr-in-sw-minified/.
 */
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { minify } from 'terser';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(__dirname);
const SRC = join(repoRoot, 'corpus/real/libraries-xhr-in-sw');
const DST = join(repoRoot, 'corpus/derived-real/libraries-xhr-in-sw-minified');

mkdirSync(DST, { recursive: true });
mkdirSync(join(DST, 'dist'), { recursive: true });

// 1) Copy everything except dist/ verbatim so the manifest, README,
//    sidepanel/, third_party/, package.json, rollup.config.mjs all
//    match upstream. The minification only touches dist/background.js.
function copyTree(src, dst) {
  for (const entry of readdirSync(src)) {
    const sp = join(src, entry);
    const dp = join(dst, entry);
    const st = statSync(sp);
    if (st.isDirectory()) {
      if (entry === 'dist') continue; // handled separately
      mkdirSync(dp, { recursive: true });
      copyTree(sp, dp);
    } else {
      copyFileSync(sp, dp);
    }
  }
}
copyTree(SRC, DST);

// 2) Minify dist/background.js with terser.
const original = readFileSync(join(SRC, 'dist/background.js'), 'utf8');
const result = await minify(
  { 'background.js': original },
  {
    sourceMap: {
      filename: 'background.js',
      url: 'background.js.map',
    },
    compress: { passes: 1 },
    mangle: true,
    format: { comments: false },
  },
);
if (!result.code || !result.map) {
  throw new Error('terser produced no code or no source map');
}

writeFileSync(join(DST, 'dist/background.js'), result.code);
// Patch the source map's `sources` to point at the original.js path
// that we'll vendor alongside, so the analyzer's source-map resolver
// finds it on disk.
const map = JSON.parse(result.map);
map.sources = ['background.original.js'];
writeFileSync(join(DST, 'dist/background.js.map'), JSON.stringify(map));

// 3) Vendor a copy of the original (unminified) source next to the map
//    so the source-map resolver succeeds. We name it background.original.js
//    to make its role obvious to readers.
copyFileSync(join(SRC, 'dist/background.js'), join(DST, 'dist/background.original.js'));

console.log(
  `Wrote derived-real fixture:\n  dst:        ${relative(repoRoot, DST)}\n  bundle:     ${result.code.length} bytes\n  source map: ${result.map.length} bytes`,
);
