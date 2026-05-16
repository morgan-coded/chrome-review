import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { analyzeExtensionDir } from '@chrome-review/parser';

/**
 * side-panel support: side-panel entry-point parsing.
 *
 * Side-panel support keeps side-panel mirrors popup/options exactly — no new finding
 * types, no new rules. These tests pin the three moving parts:
 *   - manifest parser surfaces `side_panel.default_path` as
 *     `manifest.sidePanelHtml`.
 *   - entry-point resolver emits a `side_panel_html` EntryPoint when
 *     the file exists, and an `unparseableFiles` / unresolved entry
 *     when it doesn't.
 *   - the HTML walker descends into the side-panel HTML's
 *     `<script src>` references, producing `apiUsages` from them.
 */

function makeExt(files) {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-sp-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = resolve(tmp, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  return tmp;
}

const baseManifest = (extra = {}) =>
  JSON.stringify({ manifest_version: 3, name: 't', version: '0.0.1', ...extra }, null, 2);

test('regression case: manifest parser surfaces side_panel.default_path as sidePanelHtml', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      permissions: ['sidePanel'],
      side_panel: { default_path: 'sidepanel/index.html' },
    }),
    'sidepanel/index.html': '<!doctype html><html><body></body></html>',
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    assert.ok(report.manifest.sidePanelHtml, 'sidePanelHtml must be set');
    assert.equal(report.manifest.sidePanelHtml.value, 'sidepanel/index.html');
    assert.equal(report.manifest.sidePanelHtml.loc.file, 'manifest.json');
    assert.ok(
      report.manifest.sidePanelHtml.loc.line,
      'loc.line should be set by the source-mapped parser',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case: side_panel_html appears in ParserReport.entryPoints', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      side_panel: { default_path: 'sidepanel/index.html' },
    }),
    'sidepanel/index.html': '<!doctype html><html><body></body></html>',
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const ep = report.entryPoints.find((e) => e.kind === 'side_panel_html');
    assert.ok(ep, 'entryPoints should include a side_panel_html entry');
    assert.equal(ep.file, 'sidepanel/index.html');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case: missing side_panel.default_path → unresolved[file_missing], no entry_point', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      side_panel: { default_path: 'sidepanel/missing.html' },
    }),
    // intentionally no sidepanel/missing.html
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const ep = report.entryPoints.find((e) => e.kind === 'side_panel_html');
    assert.equal(ep, undefined, 'no entry point when the HTML file is missing');
    const u = report.unresolved.find(
      (r) =>
        r.reason === 'file_missing' &&
        r.specifier === 'sidepanel/missing.html' &&
        /side_panel\.default_path/.test(r.message ?? ''),
    );
    assert.ok(u, 'unresolved[file_missing] points at the missing side-panel HTML');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case: <script src> inside the side-panel HTML is walked (API usages surface)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      permissions: ['tabs', 'sidePanel'],
      side_panel: { default_path: 'sidepanel/index.html' },
    }),
    'sidepanel/index.html':
      '<!doctype html><html><body><script src="./script.js"></script></body></html>',
    'sidepanel/script.js': 'chrome.tabs.query({});\nchrome.sidePanel.open({windowId:1});\n',
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const usageTabs = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usageTabs, 'chrome.tabs.query inside side-panel script should be detected');
    assert.equal(usageTabs.loc.file, 'sidepanel/script.js');
    const usageSidePanel = report.apiUsages.find((u) => u.api === 'chrome.sidePanel.open');
    assert.ok(usageSidePanel, 'chrome.sidePanel.* inside side-panel script should be detected');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case: leading-slash <script src> resolves from extension root, not html dir', () => {
  // Pre-regression case regression guard: the HTML walker used to join an
  // absolute-looking src (`/sidepanel/script.js`) to the HTML's
  // directory, producing `sidepanel/sidepanel/script.js` — broken on
  // real-libraries-xhr-in-sw's side panel. The fix in html.ts treats a
  // leading `/` as extension-root.
  const tmp = makeExt({
    'manifest.json': baseManifest({
      permissions: ['tabs'],
      side_panel: { default_path: 'sidepanel/index.html' },
    }),
    'sidepanel/index.html':
      '<!doctype html><html><body><script src="/sidepanel/script.js"></script></body></html>',
    'sidepanel/script.js': 'chrome.tabs.query({});\n',
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage, 'leading-slash src should resolve from extension root');
    assert.equal(usage.loc.file, 'sidepanel/script.js');
    assert.equal(
      report.unresolved.filter((r) => r.specifier?.includes('sidepanel/sidepanel')).length,
      0,
      'no double-joined path should appear in unresolved',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case: no side_panel in manifest → sidePanelHtml is undefined, no side_panel_html entry', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({}),
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    assert.equal(report.manifest.sidePanelHtml, undefined);
    assert.equal(
      report.entryPoints.find((e) => e.kind === 'side_panel_html'),
      undefined,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case: side_panel with non-string default_path → sidePanelHtml undefined (honest non-detection)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      side_panel: { default_path: 42 },
    }),
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    assert.equal(
      report.manifest.sidePanelHtml,
      undefined,
      'non-string default_path is dropped silently; no entry point emitted',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
