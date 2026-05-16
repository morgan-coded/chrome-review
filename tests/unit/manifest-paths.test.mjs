import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { analyzeExtensionDir } from '@chrome-review/parser';
import { runRules } from '@chrome-review/rules';

/**
 * Real MV3 extensions (notably uBlock Origin Lite) write manifest paths with
 * a leading slash to mean "extension root", e.g. "/js/background.js". A
 * previous implementation of normalizeRelative walked up from process CWD,
 * producing paths that escaped the extension root and made the AST walker
 * skip everything. These tests pin the fix.
 */
test('leading-slash background service_worker is resolved relative to extension root', () => {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-slash-'));
  try {
    mkdirSync(resolve(tmp, 'js'), { recursive: true });
    writeFileSync(
      resolve(tmp, 'manifest.json'),
      JSON.stringify(
        {
          manifest_version: 3,
          name: 'leading-slash',
          version: '0.0.1',
          permissions: ['storage'],
          background: { service_worker: '/js/background.js', type: 'module' },
        },
        null,
        2,
      ),
    );
    writeFileSync(
      resolve(tmp, 'js/background.js'),
      "chrome.storage.local.get(['k'], (v) => console.log(v));\n",
    );

    const { report, extras } = analyzeExtensionDir(tmp);
    const rules = runRules(report, extras.preliminaryRemoteFindings);

    // Entry-point file path should be root-relative ("js/background.js"), not
    // "/js/background.js" and not "../../../js/background.js".
    const sw = report.entryPoints.find((e) => e.kind === 'background_service_worker');
    assert.ok(sw, 'background service worker entry point should be discovered');
    assert.equal(sw.file, 'js/background.js');

    // And the walker should have actually scanned it and found storage usage.
    assert.ok(report.scannedFiles.includes('js/background.js'));
    const storage = rules.permissionFindings.find((f) => f.permission === 'storage');
    assert.equal(storage?.status, 'declared_and_used');
    assert.equal(storage?.confidence, 'HIGH');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('leading-slash content_scripts js paths are resolved relative to extension root', () => {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-slash-'));
  try {
    mkdirSync(resolve(tmp, 'js'), { recursive: true });
    writeFileSync(
      resolve(tmp, 'manifest.json'),
      JSON.stringify(
        {
          manifest_version: 3,
          name: 'cs-slash',
          version: '0.0.1',
          permissions: ['storage'],
          content_scripts: [{ matches: ['https://example.com/*'], js: ['/js/cs.js'] }],
        },
        null,
        2,
      ),
    );
    writeFileSync(resolve(tmp, 'js/cs.js'), "chrome.storage.sync.get('k');\n");

    const { report } = analyzeExtensionDir(tmp);
    assert.ok(report.scannedFiles.includes('js/cs.js'));
    assert.ok(
      report.apiUsages.some((u) => u.api.startsWith('chrome.storage.')),
      'chrome.storage usage inside a leading-slash content script must be detected',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

/**
 * When many DNR rule_resources are referenced, the inline lists in the
 * permission-diff note and the host-scope caveat must remain legible.
 */
test('long DNR rule_resources lists are truncated in notes and caveats', () => {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-trunc-'));
  try {
    mkdirSync(resolve(tmp, 'rulesets'), { recursive: true });
    const rr = [];
    for (let i = 0; i < 30; i++) {
      rr.push({ id: `r${i}`, enabled: true, path: `rulesets/r${i}.json` });
    }
    writeFileSync(
      resolve(tmp, 'manifest.json'),
      JSON.stringify(
        {
          manifest_version: 3,
          name: 'big-dnr',
          version: '0.0.1',
          permissions: ['declarativeNetRequest'],
          host_permissions: ['<all_urls>'],
          declarative_net_request: { rule_resources: rr },
        },
        null,
        2,
      ),
    );
    // None of the rule files exist → all 30 are file_missing.

    const { report, extras } = analyzeExtensionDir(tmp);
    const rules = runRules(report, extras.preliminaryRemoteFindings);

    const dnr = rules.permissionFindings.find((f) => f.permission === 'declarativeNetRequest');
    assert.ok(dnr, 'DNR finding must be present');

    // Permission note must truncate both the rule_resources list AND the
    // failure list. A safety upper bound keeps the test robust.
    assert.ok(
      /\u2026and \d+ more/.test(dnr.note),
      'note must use the "…and N more" truncation marker',
    );
    assert.ok(dnr.note.length < 1200, `note too long: ${dnr.note.length} chars`);

    const caveat = rules.caveats.find((c) => /DNR rule resource/i.test(c.message));
    assert.ok(caveat, 'expected DNR parse-failure caveat');
    assert.ok(
      /0\/30 parsed/.test(caveat.message) || /\d+\/30 parsed/.test(caveat.message),
      'caveat must report "X/30 parsed successfully"',
    );
    assert.ok(caveat.message.length < 500, `caveat too long: ${caveat.message.length} chars`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
