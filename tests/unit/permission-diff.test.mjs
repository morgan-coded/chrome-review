import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { analyzeExtensionDir } from '@chrome-review/parser';
import { runRules } from '@chrome-review/rules';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');

function run(id) {
  const { report, extras } = analyzeExtensionDir(resolve(repoRoot, 'corpus', id));
  const rules = runRules(report, extras.preliminaryRemoteFindings);
  return { report, rules };
}

function perm(rules, name) {
  return rules.permissionFindings.find((f) => f.permission === name);
}

test('service-worker: tabs + alarms HIGH used', () => {
  const { rules } = run('control-service-worker');
  const tabs = perm(rules, 'tabs');
  const alarms = perm(rules, 'alarms');
  assert.equal(tabs?.status, 'declared_and_used');
  assert.equal(tabs?.confidence, 'HIGH');
  assert.equal(alarms?.status, 'declared_and_used');
  assert.equal(alarms?.confidence, 'HIGH');
});

test('storage-heavy: storage HIGH used with multiple evidence', () => {
  const { rules } = run('control-storage-heavy');
  const storage = perm(rules, 'storage');
  assert.equal(storage?.confidence, 'HIGH');
  assert.ok(storage.evidence.length >= 3, `expected >=3 evidence, got ${storage.evidence.length}`);
});

test('declared-unused: bookmarks LOW no evidence, tabs HIGH used', () => {
  const { rules } = run('control-declared-unused');
  const bookmarks = perm(rules, 'bookmarks');
  const tabs = perm(rules, 'tabs');
  assert.equal(bookmarks?.status, 'declared_no_evidence');
  assert.equal(bookmarks?.confidence, 'LOW');
  assert.equal(tabs?.status, 'declared_and_used');
  assert.equal(tabs?.confidence, 'HIGH');
});

test('scripting-execute: scripting HIGH, activeTab MEDIUM manifest-wired', () => {
  const { rules } = run('control-scripting-execute');
  const scripting = perm(rules, 'scripting');
  const activeTab = perm(rules, 'activeTab');
  assert.equal(scripting?.confidence, 'HIGH');
  assert.equal(activeTab?.status, 'declared_manifest_wired');
  assert.equal(activeTab?.confidence, 'MEDIUM');
});

test('bundled (regression coverage): declared perms detected at MEDIUM-cap; partiallyAnalyzedFiles records the bundle', () => {
  // regression coverage: minified files are no longer
  // skipped wholesale. The walker now parses bundle.js, finds the
  // chrome.storage.local.get and chrome.tabs.query calls, and reports
  // both permissions as declared_and_used. Because the source is in a
  // partially-analyzed file with no source map (minified_no_source_map),
  // the rules engine caps the tier at MEDIUM with a rationale citing
  // partial-analysis origin. This is honest non-detection-cap, not
  // false-positive: before source-map remapping we said "no evidence" when there clearly
  // was some; now we say "evidence found, but trust at MEDIUM because
  // the source is bundle output we couldn't fully inspect".
  const { report, rules } = run('control-bundled');
  const storage = perm(rules, 'storage');
  const tabs = perm(rules, 'tabs');
  assert.equal(storage?.status, 'declared_and_used');
  assert.equal(storage?.confidence, 'MEDIUM');
  assert.match(storage?.note ?? '', /Tier capped at MEDIUM.*partially-analyzed/i);
  assert.equal(tabs?.status, 'declared_and_used');
  assert.equal(tabs?.confidence, 'MEDIUM');
  // The file is now in partiallyAnalyzedFiles, NOT in unparseableFiles
  // (it was successfully parsed).
  assert.ok(
    report.partiallyAnalyzedFiles.some(
      (p) => p.path === 'bundle.js' && p.reason === 'minified_no_source_map',
    ),
    'bundle.js should be in partiallyAnalyzedFiles with reason minified_no_source_map',
  );
});

test('content-script-heavy: chrome.runtime.* usage does NOT produce undeclared_but_used', () => {
  const { rules } = run('control-content-script-heavy');
  const runtime = rules.permissionFindings.find(
    (f) => f.permission === 'runtime' && f.status === 'undeclared_but_used',
  );
  assert.equal(runtime, undefined, 'runtime must not be flagged undeclared-but-used');
});

test('dnr: declarativeNetRequest HIGH used', () => {
  const { rules } = run('control-dnr');
  const dnr = perm(rules, 'declarativeNetRequest');
  assert.equal(dnr?.confidence, 'HIGH');
});

test('broad-host: remote <script src="https://..."> detected in popup.html', () => {
  const { rules } = run('control-broad-host');
  const remote = rules.remoteCodeFindings.find((f) => f.kind === 'html_remote_script_src');
  assert.ok(remote, 'expected html_remote_script_src finding');
  assert.equal(remote.confidence, 'HIGH');
  assert.ok(remote.loc.file.endsWith('popup.html'));
});

test('real cookie-clearer: tabs usage without "tabs" permission reports MEDIUM, not HIGH', () => {
  const { rules } = run('real/cookie-clearer');
  const tabs = rules.permissionFindings.find(
    (f) => f.permission === 'tabs' && f.status === 'undeclared_but_used',
  );
  assert.ok(tabs, 'expected tabs to be reported as undeclared_but_used');
  assert.equal(
    tabs.confidence,
    'MEDIUM',
    'tabs undeclared-but-used must be MEDIUM (nuanced), not HIGH — otherwise we would falsely claim Chrome will reject',
  );
  assert.ok(
    /tab\.url/i.test(tabs.note),
    'nuanced note should mention tab.url/title — not the generic "Chrome will reject" copy',
  );
});

test('real cookie-clearer: exit-code policy — MEDIUM nuanced finding does NOT trigger hard exit', () => {
  // The CLI exit policy keys on HIGH. Verify no HIGH undeclared_but_used here.
  const { rules } = run('real/cookie-clearer');
  const highUndeclared = rules.permissionFindings.find(
    (f) => f.status === 'undeclared_but_used' && f.confidence === 'HIGH',
  );
  assert.equal(highUndeclared, undefined);
});

test('real libraries-xhr-in-sw: declared sidePanel auto-matches chrome.sidePanel.* usage at MEDIUM', () => {
  const { rules } = run('real/libraries-xhr-in-sw');
  const sidePanel = rules.permissionFindings.find((f) => f.permission === 'sidePanel');
  assert.ok(sidePanel, 'sidePanel finding must be present');
  assert.equal(
    sidePanel.status,
    'declared_and_used',
    'sidePanel declared + chrome.sidePanel.* called → declared_and_used (auto-matched)',
  );
  assert.equal(
    sidePanel.confidence,
    'MEDIUM',
    'auto-matched inference is MEDIUM, not HIGH — the mapping is inferred from name equivalence',
  );
  assert.ok(sidePanel.evidence.length >= 2, 'should include chrome.sidePanel.* evidence');
  assert.ok(
    sidePanel.evidence.every((e) => e.api.startsWith('chrome.sidePanel.')),
    'evidence must be chrome.sidePanel.* calls',
  );
  // And the "outside-supported-set" caveat must NOT double-report sidePanel
  // (it was absorbed into the declared-and-used finding).
  const outsideCaveat = rules.caveats.find((c) =>
    /outside the initial supported set/i.test(c.message),
  );
  if (outsideCaveat) {
    assert.ok(
      !/sidePanel/.test(outsideCaveat.message),
      'sidePanel was absorbed into a finding and must not appear in the outside-set caveat',
    );
  }
});

test('real catifier: declarativeNetRequest with rule_resources → declared_manifest_wired MEDIUM', () => {
  const { rules } = run('real/catifier');
  const dnr = rules.permissionFindings.find((f) => f.permission === 'declarativeNetRequest');
  assert.ok(dnr, 'declarativeNetRequest finding must be present');
  assert.equal(dnr.status, 'declared_manifest_wired');
  assert.equal(dnr.confidence, 'MEDIUM');
  assert.ok(
    /rule_resources/.test(dnr.note),
    'note must explain the manifest wiring (mention rule_resources)',
  );
  // It must NOT say "unused" or "no evidence".
  assert.ok(
    !/no evidence|unused/i.test(dnr.note),
    'note must not falsely claim the permission is unused',
  );
});

test('real focus-mode: scripting HIGH, activeTab MEDIUM manifest-wired, no undeclared findings', () => {
  const { rules } = run('real/focus-mode');
  const scripting = rules.permissionFindings.find((f) => f.permission === 'scripting');
  const activeTab = rules.permissionFindings.find((f) => f.permission === 'activeTab');
  assert.equal(scripting?.status, 'declared_and_used');
  assert.equal(scripting?.confidence, 'HIGH');
  assert.equal(activeTab?.status, 'declared_manifest_wired');
  assert.equal(activeTab?.confidence, 'MEDIUM');
  const undeclared = rules.permissionFindings.filter((f) => f.status === 'undeclared_but_used');
  assert.deepEqual(
    undeclared,
    [],
    `focus-mode must not produce any undeclared_but_used findings (got ${undeclared.map((f) => f.permission).join(', ')})`,
  );
});
