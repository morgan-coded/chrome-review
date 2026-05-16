import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { analyzeExtensionDir } from '@chrome-review/parser';
import { runRules, runHostScopeRules } from '@chrome-review/rules';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');

function run(idOrPath) {
  const extRoot = idOrPath.startsWith('/') ? idOrPath : resolve(repoRoot, 'corpus', idOrPath);
  const { report, extras } = analyzeExtensionDir(extRoot);
  const rules = runRules(report, extras.preliminaryRemoteFindings);
  return { report, rules };
}

// --- Positive case: broad declared + narrow observed → MEDIUM finding. ---
test('overbroad-host: <all_urls> + narrow content_scripts → MEDIUM overbroad_host_permission', () => {
  const { rules } = run('control-overbroad-host');
  const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
  assert.ok(finding, 'expected overbroad_host_permission finding');
  assert.equal(finding.confidence, 'MEDIUM');
  assert.equal(finding.declaredPatterns.length, 1);
  assert.equal(finding.declaredPatterns[0].value, '<all_urls>');
  assert.deepEqual(finding.observedPatterns, ['https://example.com/*', 'https://example.org/*']);
  assert.ok(finding.declaredAt?.line, 'declaredAt should include a line number');
  assert.ok(
    /narrowing host_permissions/i.test(finding.explanation),
    'explanation should suggest narrowing',
  );
});

// --- Negative case: broad declared + broad observed → no finding. ---
test('broad-host fixture: <all_urls> declared AND matched in content_scripts → no host-scope finding', () => {
  const { rules } = run('control-broad-host');
  const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
  assert.equal(
    finding,
    undefined,
    'broad scope is justified by broad content_scripts; analyzer must not flag it',
  );
});

// --- Negative case: narrow declared + narrow observed → no finding. ---
test('content-script-heavy: narrow hosts declared and observed → no host-scope finding', () => {
  const { rules } = run('control-content-script-heavy');
  const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
  assert.equal(finding, undefined);
});

// --- No content_scripts: caveat instead of finding. ---
test('real cookie-clearer: <all_urls> but no content_scripts → caveat, not finding', () => {
  const { rules } = run('real/cookie-clearer');
  const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
  assert.equal(
    finding,
    undefined,
    'without content_scripts we cannot prove narrowness; must emit caveat only',
  );
  const caveat = rules.caveats.find((c) => /Broad host_permissions declared/i.test(c.message));
  assert.ok(caveat, 'expected a caveat explaining why no finding was emitted');
});

// --- activeTab + scripting down-weights to LOW. ---
test('activeTab + scripting + broad host → LOW, not MEDIUM', () => {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-hs-'));
  try {
    writeFileSync(
      resolve(tmp, 'manifest.json'),
      JSON.stringify(
        {
          manifest_version: 3,
          name: 'test',
          version: '0.0.1',
          permissions: ['activeTab', 'scripting'],
          host_permissions: ['<all_urls>'],
          content_scripts: [{ matches: ['https://example.com/*'], js: ['cs.js'] }],
        },
        null,
        2,
      ),
    );
    writeFileSync(resolve(tmp, 'cs.js'), '// nothing\n');
    const { rules } = run(tmp);
    const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
    assert.ok(finding, 'still emit a finding, but at lower confidence');
    assert.equal(finding.confidence, 'LOW');
    assert.ok(
      /activeTab and scripting/i.test(finding.explanation),
      'explanation should mention the justification',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// --- http://*/* + https://*/* combo counts as broad. ---
test('http://*/* + https://*/* declared is treated as broad', () => {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-hs-'));
  try {
    writeFileSync(
      resolve(tmp, 'manifest.json'),
      JSON.stringify(
        {
          manifest_version: 3,
          name: 'test',
          version: '0.0.1',
          host_permissions: ['http://*/*', 'https://*/*'],
          content_scripts: [{ matches: ['https://example.com/*'], js: ['cs.js'] }],
        },
        null,
        2,
      ),
    );
    writeFileSync(resolve(tmp, 'cs.js'), '// nothing\n');
    const { rules } = run(tmp);
    const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
    assert.ok(finding, 'http://*/* + https://*/* combined should count as broad');
    assert.equal(finding.declaredPatterns.length, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// --- runHostScopeRules is pure over a parser report (no extra IO). ---
test('runHostScopeRules is callable standalone on an already-built parser report', () => {
  const extRoot = resolve(repoRoot, 'corpus/control-overbroad-host');
  const { report } = analyzeExtensionDir(extRoot);
  const { findings } = runHostScopeRules(report);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'overbroad_host_permission');
});
