import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { analyzeExtensionDir } from '@chrome-review/parser';

/**
 * Regression coverage — executeScript call-shape.
 *
 * Each chrome.scripting.executeScript and chrome.tabs.executeScript call
 * site is surfaced in ParserReport.executeScriptInjections with the
 * after executeScript schema cleanup contract:
 *   - `site` (renamed from `loc` in executeScript schema update) — the call site SourceLocation.
 *   - `origin: 'scripting' | 'tabs-legacy'` (kebab-case in executeScript schema update).
 *   - `target: { resolved: true, tabId?, frameIds?, documentIds?, allFrames? }`
 *           | { resolved: false, reason: '...' }`
 *     — discriminated union replaces the before executeScript schema cleanup `target: null +
 *     top-level targetReason`.
 *   - `files: string[] | null`
 *   - `func: boolean`
 *   - `world?: 'MAIN' | 'ISOLATED'`
 */

function makeExt(files) {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-exec-'));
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
      background: { service_worker: 'bg.js', type: 'module' },
      ...extra,
    },
    null,
    2,
  );

// ---------- modern API: scripting ----------

test('scripting: { target: { tabId: 1 }, files: ["cs.js"] } → resolved fully', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['scripting'] }),
    'bg.js': "chrome.scripting.executeScript({ target: { tabId: 1 }, files: ['cs.js'] });\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    assert.equal(report.executeScriptInjections.length, 1);
    const inj = report.executeScriptInjections[0];
    assert.equal(inj.origin, 'scripting');
    assert.deepEqual(inj.target, { resolved: true, tabId: 1 });
    assert.deepEqual(inj.files, ['cs.js']);
    assert.equal(inj.func, false);
    assert.ok(inj.site, 'executeScript schema update renamed `loc` to `site`');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripting: func with no files → func=true, files=null', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['scripting'] }),
    'bg.js':
      'chrome.scripting.executeScript({ target: { tabId: 1 }, func: () => document.title });\n',
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const inj = report.executeScriptInjections[0];
    assert.ok(inj);
    assert.equal(inj.func, true);
    assert.equal(inj.files, null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripting: world: "MAIN" recorded; allFrames: true recorded on target', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['scripting'] }),
    'bg.js':
      "chrome.scripting.executeScript({ target: { tabId: 5, allFrames: true }, files: ['cs.js'], world: 'MAIN' });\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const inj = report.executeScriptInjections[0];
    assert.equal(inj.world, 'MAIN');
    assert.deepEqual(inj.target, { resolved: true, tabId: 5, allFrames: true });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripting: target.frameIds + documentIds literal arrays resolved', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['scripting'] }),
    'bg.js':
      "chrome.scripting.executeScript({ target: { tabId: 1, frameIds: [0, 2], documentIds: ['abc', 'def'] }, files: ['x.js'] });\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const inj = report.executeScriptInjections[0];
    assert.deepEqual(inj.target, {
      resolved: true,
      tabId: 1,
      frameIds: [0, 2],
      documentIds: ['abc', 'def'],
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripting: non-literal tabId → target.resolved=false with reason (executeScript schema update)', () => {
  // Tier rationale : we cannot know what tabId resolves to at
  // runtime. before executeScript schema cleanup the analyzer returned target=null +
  // targetReason='target_not_object_literal' at top level. after executeScript schema cleanup
  // the discriminant moves into target itself: { resolved: false,
  // reason: 'target_not_object_literal' }. The information content
  // is identical; the public shape is cleaner.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['scripting'] }),
    'bg.js':
      "let id = 7; chrome.scripting.executeScript({ target: { tabId: id }, files: ['x.js'] });\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const inj = report.executeScriptInjections[0];
    assert.ok(inj);
    assert.deepEqual(inj.target, { resolved: false, reason: 'target_not_object_literal' });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripting: missing target arg → target.resolved=false reason=no_target_property (executeScript schema update)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['scripting'] }),
    'bg.js': "chrome.scripting.executeScript({ files: ['x.js'] });\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const inj = report.executeScriptInjections[0];
    assert.ok(inj);
    assert.deepEqual(inj.target, { resolved: false, reason: 'no_target_property' });
    assert.deepEqual(inj.files, ['x.js']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripting: first arg not an object literal → target.resolved=false (executeScript schema update)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['scripting'] }),
    'bg.js':
      "const opts = { target: { tabId: 1 }, files: ['x.js'] };\nchrome.scripting.executeScript(opts);\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const inj = report.executeScriptInjections[0];
    assert.ok(inj);
    assert.deepEqual(inj.target, { resolved: false, reason: 'first_arg_not_object_literal' });
    assert.equal(inj.files, null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- legacy API: tabs.executeScript (now origin='tabs-legacy' per executeScript schema update) ----------

test('tabs-legacy: chrome.tabs.executeScript(tabId, { file: "cs.js" }) → origin=tabs-legacy (executeScript schema update rename)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "chrome.tabs.executeScript(5, { file: 'cs.js' });\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const inj = report.executeScriptInjections[0];
    assert.ok(inj);
    assert.equal(inj.origin, 'tabs-legacy');
    assert.deepEqual(inj.target, { resolved: true, tabId: 5 });
    assert.deepEqual(inj.files, ['cs.js']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('tabs-legacy: chrome.tabs.executeScript({ file: "cs.js" }) (no tabId arg) → target.resolved=false', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "chrome.tabs.executeScript({ file: 'cs.js' });\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const inj = report.executeScriptInjections[0];
    assert.ok(inj);
    assert.equal(inj.origin, 'tabs-legacy');
    // regression coverage: legacy single-arg form interprets the arg as
    // the details object. Since we have no tabId, target.resolved=false
    // with reason='no_details_arg' from the pre-arg-shape logic.
    assert.equal(inj.target.resolved, false);
    assert.deepEqual(inj.files, ['cs.js']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- multiple call sites ----------

test('multiple call sites are recorded individually', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['scripting'] }),
    'bg.js':
      "chrome.scripting.executeScript({ target: { tabId: 1 }, files: ['a.js'] });\n" +
      "chrome.scripting.executeScript({ target: { tabId: 2 }, files: ['b.js'] });\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    assert.equal(report.executeScriptInjections.length, 2);
    const tabIds = report.executeScriptInjections
      .map((i) => (i.target.resolved ? i.target.tabId : null))
      .sort();
    assert.deepEqual(tabIds, [1, 2]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- negatives ----------

test('NEGATIVE: aliased chrome.scripting.executeScript via destructure NOT extracted (yet)', () => {
  // Explicit non-coverage: alias-resolved member chains for
  // executeScript are deferred. Documented in matchExecuteScriptCall.
  // If a future revision adds it, this test should be inverted.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['scripting'] }),
    'bg.js':
      "const { scripting } = chrome;\nscripting.executeScript({ target: { tabId: 1 }, files: ['x.js'] });\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    assert.equal(
      report.executeScriptInjections.length,
      0,
      'aliased executeScript is intentional non-detection (honest partial coverage)',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('NEGATIVE: chrome.scripting.insertCSS is NOT executeScript', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['scripting'] }),
    'bg.js': "chrome.scripting.insertCSS({ target: { tabId: 1 }, files: ['style.css'] });\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    assert.equal(report.executeScriptInjections.length, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
