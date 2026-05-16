import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { parseManifest } from '@chrome-review/parser';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');

test('parseManifest: popup-only extracts name/version and no permissions', () => {
  const m = parseManifest(resolve(repoRoot, 'corpus/control-popup-only'));
  assert.equal(m.manifestVersion, 3);
  assert.equal(m.name, 'Control: Popup Only');
  assert.equal(m.version, '0.0.1');
  assert.deepEqual(
    m.permissions.map((p) => p.value),
    [],
  );
  assert.equal(m.actionPopupHtml?.value, 'popup.html');
  assert.ok(m.actionPopupHtml?.loc.line, 'popup location line should be set');
});

test('parseManifest: service worker + permissions recorded with source locations', () => {
  const m = parseManifest(resolve(repoRoot, 'corpus/control-service-worker'));
  assert.equal(m.backgroundServiceWorker?.value, 'background.js');
  const perms = m.permissions.map((p) => p.value);
  assert.deepEqual(perms, ['tabs', 'alarms']);
  for (const p of m.permissions) {
    assert.ok(p.loc.line && p.loc.line > 0, `permission ${p.value} missing line`);
  }
});

test('parseManifest: content_scripts with multiple entries', () => {
  const m = parseManifest(resolve(repoRoot, 'corpus/control-content-script-heavy'));
  assert.equal(m.contentScripts.length, 2);
  assert.deepEqual(m.contentScripts[0].matches, ['https://example.com/*']);
  assert.deepEqual(
    m.contentScripts[0].js.map((j) => j.value),
    ['cs-example-com.js', 'common.js'],
  );
  assert.equal(m.contentScripts[1].runAt, 'document_end');
});

test('parseManifest: host_permissions broad detected', () => {
  const m = parseManifest(resolve(repoRoot, 'corpus/control-broad-host'));
  assert.deepEqual(
    m.hostPermissions.map((h) => h.value),
    ['<all_urls>'],
  );
});
