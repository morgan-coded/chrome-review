import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { analyzeExtensionDir } from '@chrome-review/parser';
import { runRules } from '@chrome-review/rules';

/**
 * Regression coverage — source-map honesty.
 *
 * The analyzer NO LONGER skips minified files wholesale (initial analyzer work
 * behavior). It records each as a PartiallyAnalyzedFile entry with a
 * reason that pins the FIX path:
 *
 *   - 'minified_no_source_map'  → bundle ships without a map.
 *   - 'source_map_missing'      → references a map not on disk.
 *   - 'source_map_invalid'      → map exists but unusable (bad JSON,
 *                                  or sources not on disk, or empty).
 *   - 'source_map_resolved'     → map present, valid, sources resolve;
 *                                  every finding from this file is
 *                                  REMAPPED via TraceMap to its
 *                                  original source position.
 *
 * Findings from non-`source_map_resolved` partially-analyzed files have
 * their tier capped at MEDIUM by the rules engine (covered in the
 * companion test below + tests/unit/permission-diff.test.mjs).
 *
 * Tier rationale : full source-map remapping recovers full-
 * confidence locations; partial analysis without remapping caps
 * tier — honest non-detection-cap rather than silent miss.
 */

function makeExt(files) {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-srcmap-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = resolve(tmp, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  return tmp;
}

const baseManifest = (extra = {}) =>
  JSON.stringify(
    {
      manifest_version: 3,
      name: 't',
      version: '0.0.1',
      background: { service_worker: 'bundle.js' },
      ...extra,
    },
    null,
    2,
  );

// A line longer than 2000 chars triggers the looksMinified heuristic.
const minifiedLine = `var a=1${',b=2'.repeat(1000)};`; // > 2000 chars
const minifiedNoMap = `${minifiedLine}\n`;
const minifiedWithMap = (mapHref) => `${minifiedLine}\n//# sourceMappingURL=${mapHref}\n`;

// ---------- minified, no source map ----------

test('minified file with no source map → partiallyAnalyzed reason=minified_no_source_map (file IS walked, NOT in unparseableFiles)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bundle.js': minifiedNoMap,
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const partial = report.partiallyAnalyzedFiles.find((p) => p.path === 'bundle.js');
    assert.ok(partial, 'expected partiallyAnalyzedFiles entry for bundle.js');
    assert.equal(partial.reason, 'minified_no_source_map');
    assert.equal(partial.sourceMapPath, undefined);
    // regression coverage: minified files that PARSE successfully are NOT
    // added to unparseableFiles (parsing succeeded; only the source-map
    // status is partial). They appear in scannedFiles instead, and the
    // rules engine caps any evidence-derived tier via partiallyAnalyzedFiles.
    assert.ok(report.scannedFiles.includes('bundle.js'));
    assert.ok(!report.unparseableFiles.includes('bundle.js'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- minified, source map referenced and present ----------

test('minified file + valid source map (sources on disk) → source_map_resolved with resolvedSources', () => {
  // The map's `sources` must resolve on disk (per source-map regression) for the entry to
  // count as resolved. We provide a stub original.js next to the map.
  const validMap = JSON.stringify({
    version: 3,
    sources: ['original.js'],
    names: [],
    mappings: '',
  });
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bundle.js': minifiedWithMap('bundle.js.map'),
    'bundle.js.map': validMap,
    'original.js': '// stub original\n',
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const partial = report.partiallyAnalyzedFiles.find((p) => p.path === 'bundle.js');
    assert.ok(partial);
    assert.equal(partial.reason, 'source_map_resolved');
    assert.equal(partial.sourceMapPath, 'bundle.js.map');
    assert.deepEqual(partial.resolvedSources, ['original.js']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('minified file + valid map but sources NOT on disk → source_map_invalid', () => {
  // Per regression coverage: a map that parses but references sources we
  // can't resolve on disk is NOT useful for remapping; classify as
  // invalid so the user is told the map is broken.
  const validMap = JSON.stringify({
    version: 3,
    sources: ['nope.js'],
    names: [],
    mappings: '',
  });
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bundle.js': minifiedWithMap('bundle.js.map'),
    'bundle.js.map': validMap,
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const partial = report.partiallyAnalyzedFiles.find((p) => p.path === 'bundle.js');
    assert.ok(partial);
    assert.equal(partial.reason, 'source_map_invalid');
    assert.equal(partial.sourceMapPath, 'bundle.js.map');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- minified, source map referenced but missing on disk ----------

test('minified file + sourceMappingURL but map file missing → source_map_missing', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bundle.js': minifiedWithMap('bundle.js.map'),
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const partial = report.partiallyAnalyzedFiles.find((p) => p.path === 'bundle.js');
    assert.ok(partial);
    assert.equal(partial.reason, 'source_map_missing');
    assert.equal(partial.sourceMapPath, 'bundle.js.map');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- minified, source map referenced and present but invalid ----------

test('minified file + invalid source map JSON → source_map_invalid', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bundle.js': minifiedWithMap('bundle.js.map'),
    'bundle.js.map': 'not-json',
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const partial = report.partiallyAnalyzedFiles.find((p) => p.path === 'bundle.js');
    assert.ok(partial);
    assert.equal(partial.reason, 'source_map_invalid');
    assert.equal(partial.sourceMapPath, 'bundle.js.map');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- source map in subdirectory (path resolution) ----------

test('sourceMappingURL=./maps/x.js.map → resolved relative to the .js file', () => {
  const validMap = JSON.stringify({
    version: 3,
    sources: ['../original.js'],
    names: [],
    mappings: '',
  });
  const tmp = makeExt({
    'manifest.json': baseManifest({ background: { service_worker: 'dist/bundle.js' } }),
    'dist/bundle.js': minifiedWithMap('./maps/bundle.js.map'),
    'dist/maps/bundle.js.map': validMap,
    'dist/original.js': '// stub original\n',
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const partial = report.partiallyAnalyzedFiles.find((p) => p.path === 'dist/bundle.js');
    assert.ok(partial);
    assert.equal(partial.reason, 'source_map_resolved');
    assert.match(partial.sourceMapPath ?? '', /maps\/bundle\.js\.map$/);
    // The map declares `../original.js` — relative to the map dir
    // `dist/maps/`, that resolves to `dist/original.js`.
    assert.deepEqual(partial.resolvedSources, ['dist/original.js']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- data: URL inline source map ----------

test('inline data: source map (with declared sources) → source_map_resolved', () => {
  // base64 of {"version":3,"sources":["original.js"],"names":[],"mappings":""}
  const inline =
    'data:application/json;base64,eyJ2ZXJzaW9uIjozLCJzb3VyY2VzIjpbIm9yaWdpbmFsLmpzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiIifQ==';
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bundle.js': minifiedWithMap(inline),
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const partial = report.partiallyAnalyzedFiles.find((p) => p.path === 'bundle.js');
    assert.ok(partial);
    assert.equal(partial.reason, 'source_map_resolved');
    assert.equal(partial.sourceMapPath, '<inline>');
    assert.deepEqual(partial.resolvedSources, ['original.js']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('inline data: source map with EMPTY sources → source_map_invalid', () => {
  // The before source-map remapping test of this shape used an empty-sources map and asserted
  // resolved; source-map regression tightens the contract: empty sources means the map
  // can't drive remapping, so we classify invalid.
  const empty =
    'data:application/json;base64,eyJ2ZXJzaW9uIjozLCJzb3VyY2VzIjpbXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6IiJ9';
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bundle.js': minifiedWithMap(empty),
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const partial = report.partiallyAnalyzedFiles.find((p) => p.path === 'bundle.js');
    assert.ok(partial);
    assert.equal(partial.reason, 'source_map_invalid');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- non-minified file is NOT partial ----------

test('NEGATIVE: non-minified file produces no partiallyAnalyzed entry', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bundle.js': 'chrome.storage.local.set({k:1});\n',
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const partial = report.partiallyAnalyzedFiles.find((p) => p.path === 'bundle.js');
    assert.equal(
      partial,
      undefined,
      'normal source files must not appear in partiallyAnalyzedFiles',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- source-map regression: actual remapping end-to-end ----------

test('regression coverage: chrome.* in minified file with valid source map → finding loc remapped', async () => {
  // Build a real source map programmatically via @jridgewell/gen-mapping
  // rather than hand-rolling VLQ. The map declares one mapping: from
  // generated line 1 col 0 (where `chrome` starts in the "minified"
  // bundle) to original.js line 5 col 4.
  const { GenMapping, addMapping, toEncodedMap } = await import('@jridgewell/gen-mapping');
  const gen = new GenMapping({ file: 'bundle.js' });
  addMapping(gen, {
    generated: { line: 1, column: 0 },
    source: 'original.js',
    original: { line: 5, column: 4 },
    name: 'chrome',
  });
  const mapJson = JSON.stringify(toEncodedMap(gen));

  // The first line must be > 2000 chars to trigger looksMinified (the
  // heuristic that gates source-map handling). Pad with `;a;` repeats
  // AFTER the chrome.tabs.query call so the call still starts at col 0.
  const padding = ';a'.repeat(1100);
  const minified = `chrome.tabs.query({});${padding}\n//# sourceMappingURL=bundle.js.map\n`;
  const tmp = makeExt({
    'manifest.json': baseManifest({
      permissions: ['tabs'],
    }),
    'bundle.js': minified,
    'bundle.js.map': mapJson,
    'original.js': '// line 1\n// line 2\n// line 3\n// line 4\n    chrome.tabs.query({});\n',
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const partial = report.partiallyAnalyzedFiles.find((p) => p.path === 'bundle.js');
    assert.ok(partial);
    assert.equal(partial.reason, 'source_map_resolved');

    // The chrome.tabs.query usage was emitted. Its loc should be
    // remapped from bundle.js to original.js line 5.
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage, 'chrome.tabs.query should be detected even in the "minified" bundle');
    assert.equal(
      usage.loc.file,
      'original.js',
      `expected remapped file=original.js; got file=${usage.loc.file} line=${usage.loc.line}`,
    );
    assert.equal(usage.loc.line, 5);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- source-map regression: MEDIUM cap when source map missing ----------

test('regression coverage: minified + missing source map + chrome.* call → declared_and_used MEDIUM (capped)', () => {
  // Minified bundle that declares storage and uses chrome.storage.* but
  // has no resolvable source map. The rules engine caps
  // declared_and_used HIGH → MEDIUM with a partial-analysis rationale.
  const minified = `chrome.storage.local.set({k:1});var x=${'1+'.repeat(1100)}1;\n//# sourceMappingURL=missing.js.map\n`;
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['storage'] }),
    'bundle.js': minified,
  });
  try {
    const { report, extras } = analyzeExtensionDir(tmp);
    const rules = runRules(report, extras.preliminaryRemoteFindings);
    const storage = rules.permissionFindings.find((f) => f.permission === 'storage');
    assert.ok(storage);
    assert.equal(storage.status, 'declared_and_used');
    assert.equal(
      storage.confidence,
      'MEDIUM',
      'tier must be capped at MEDIUM by partial-analysis cap',
    );
    assert.match(storage.note, /Tier capped at MEDIUM.*partially-analyzed/i);
    assert.match(storage.note, /bundle\.js/);
    assert.match(storage.note, /source_map_missing/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: minified + RESOLVED source map → tier NOT capped (remapping recovers full confidence)', () => {
  const minified = 'chrome.storage.local.set({k:1});\n//# sourceMappingURL=bundle.js.map\n';
  const map = JSON.stringify({
    version: 3,
    file: 'bundle.js',
    sources: ['original.js'],
    names: [],
    mappings: 'AAAA',
  });
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['storage'] }),
    'bundle.js': minified,
    'bundle.js.map': map,
    'original.js': 'chrome.storage.local.set({k:1});\n',
  });
  try {
    const { report, extras } = analyzeExtensionDir(tmp);
    const rules = runRules(report, extras.preliminaryRemoteFindings);
    const storage = rules.permissionFindings.find((f) => f.permission === 'storage');
    assert.ok(storage);
    // Should be HIGH because evidence was remapped to a resolved source.
    // The cap rule explicitly EXCLUDES source_map_resolved files.
    assert.equal(storage.status, 'declared_and_used');
    assert.equal(
      storage.confidence,
      'HIGH',
      'source_map_resolved partial-analysis status must NOT trigger the MEDIUM cap',
    );
    // The capped-at-MEDIUM note must be absent.
    assert.doesNotMatch(storage.note ?? '', /Tier capped at MEDIUM/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
