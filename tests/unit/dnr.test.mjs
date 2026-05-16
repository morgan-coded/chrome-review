import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { analyzeExtensionDir, summarizeDnrRuleSets, parseManifest } from '@chrome-review/parser';
import { runRules } from '@chrome-review/rules';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');

function run(rel) {
  const extRoot = rel.startsWith('/') ? rel : resolve(repoRoot, 'corpus', rel);
  const { report, extras } = analyzeExtensionDir(extRoot);
  const rules = runRules(report, extras.preliminaryRemoteFindings);
  return { report, rules };
}

// Acceptance criterion 1: DNR JSON contributes structured permission evidence.
test('catifier: permission note includes parsed rule count + action mix', () => {
  const { report, rules } = run('real/catifier');
  assert.equal(report.dnrRuleSets.length, 1);
  const summary = report.dnrRuleSets[0];
  assert.equal(summary.status, 'parsed');
  assert.equal(summary.ruleCount, 2);
  assert.equal(summary.actionTypes.redirect, 2);

  const dnr = rules.permissionFindings.find((f) => f.permission === 'declarativeNetRequest');
  assert.ok(dnr, 'declarativeNetRequest finding must be present');
  assert.equal(dnr.status, 'declared_manifest_wired');
  assert.equal(dnr.confidence, 'MEDIUM');
  assert.ok(/2 rules/.test(dnr.note), 'note must cite parsed rule count');
  assert.ok(/redirect/.test(dnr.note), 'note must cite the redirect action mix');
});

// Acceptance criterion 2: DNR URL filters inform host-scope (positive narrowing).
test('control-dnr-narrow-host: DNR-anchored hosts narrow <all_urls> → LOW overbroad finding (4 distinct hosts → partially_broader)', () => {
  const { rules } = run('control-dnr-narrow-host');
  const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
  assert.ok(finding, 'expected overbroad_host_permission finding driven by DNR rules');
  // Tier rule: ≥3 distinct observed hosts under a broad
  // declaration → partially_broader_declared → LOW. This fixture has 4
  // distinct hosts (tracker.example.com, ads.example.com,
  // evil.example.net, tracker-cdn.example.org). Pre-A6 the tier was
  // always MEDIUM regardless of evidence count; the new rule is data-driven.
  assert.equal(finding.confidence, 'LOW');
  assert.match(
    finding.explanation,
    /partially explained|distinct observed/i,
    'explanation should reflect the partially_broader tier rationale',
  );
  // Observed list should include DNR-derived hosts (prefixed 'dnr:').
  assert.ok(
    finding.observedPatterns.some((p) => p.startsWith('dnr:')),
    'observed patterns should include DNR-derived hosts',
  );
  // Specific host should be present.
  assert.ok(
    finding.observedPatterns.includes('dnr:tracker.example.com'),
    'observed should include host extracted from ||tracker.example.com^',
  );
  assert.ok(
    finding.observedPatterns.includes('dnr:evil.example.net'),
    'observed should include host from requestDomains',
  );
});

// Acceptance criterion 2 (negative): unanchored DNR rules → no finding, caveat only.
test('real-catifier: unanchored DNR urlFilter → no overbroad finding, caveat explains why', () => {
  const { rules } = run('real/catifier');
  const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
  assert.equal(
    finding,
    undefined,
    'when DNR scope is broad (unanchored urlFilter), rule must not claim overbreadth',
  );
  const caveat = rules.caveats.find((c) => /unanchored urlFilter/i.test(c.message));
  assert.ok(caveat, 'expected a caveat citing unanchored urlFilter specifically');
});

// Acceptance criterion 3: malformed/unreadable DNR JSON degrades gracefully.
test('malformed DNR JSON → DnrRuleSetSummary.status=parse_error + caveat, no false narrowing', () => {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-dnr-'));
  try {
    writeFileSync(
      resolve(tmp, 'manifest.json'),
      JSON.stringify(
        {
          manifest_version: 3,
          name: 'malformed-dnr',
          version: '0.0.1',
          permissions: ['declarativeNetRequest'],
          host_permissions: ['<all_urls>'],
          declarative_net_request: {
            rule_resources: [{ id: 'ruleset_1', enabled: true, path: 'rules.json' }],
          },
        },
        null,
        2,
      ),
    );
    writeFileSync(resolve(tmp, 'rules.json'), '{not valid json');

    const manifest = parseManifest(tmp);
    const summaries = summarizeDnrRuleSets(tmp, manifest);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].status, 'parse_error');
    assert.ok(summaries[0].message, 'malformed DNR should carry an explanatory message');

    const { rules } = run(tmp);
    // No overbroad finding — we can't narrow when we can't parse.
    const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
    assert.equal(finding, undefined, 'must not narrow when DNR JSON is malformed');
    // Caveat must explain the parse failure.
    const caveat = rules.caveats.find((c) =>
      /could not be fully parsed|parse_error/i.test(c.message),
    );
    assert.ok(caveat, 'expected a caveat describing the DNR parse failure');
    // Permission finding should still mention the failure.
    const dnr = rules.permissionFindings.find((f) => f.permission === 'declarativeNetRequest');
    assert.ok(dnr, 'declarativeNetRequest finding should still be present');
    assert.ok(
      /Could not read or parse|parse_error/i.test(dnr.note),
      'permission note must explain the parse failure',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// File-missing DNR JSON degrades just as gracefully.
test('missing DNR JSON → status=file_missing, no false narrowing', () => {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-dnr-'));
  try {
    writeFileSync(
      resolve(tmp, 'manifest.json'),
      JSON.stringify(
        {
          manifest_version: 3,
          name: 'missing-dnr',
          version: '0.0.1',
          permissions: ['declarativeNetRequest'],
          host_permissions: ['<all_urls>'],
          declarative_net_request: {
            rule_resources: [{ id: 'r', enabled: true, path: 'does-not-exist.json' }],
          },
        },
        null,
        2,
      ),
    );

    const manifest = parseManifest(tmp);
    const summaries = summarizeDnrRuleSets(tmp, manifest);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].status, 'file_missing');

    const { rules } = run(tmp);
    const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
    assert.equal(finding, undefined, 'must not narrow on missing DNR files');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// Host extraction sanity checks through the public API.
test('DNR urlFilter host extraction: || anchor, | scheme-anchor, scheme://, unanchored', () => {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-dnr-'));
  try {
    writeFileSync(
      resolve(tmp, 'manifest.json'),
      JSON.stringify(
        {
          manifest_version: 3,
          name: 'urlfilter-cases',
          version: '0.0.1',
          permissions: ['declarativeNetRequest'],
          host_permissions: ['<all_urls>'],
          declarative_net_request: {
            rule_resources: [{ id: 'r', enabled: true, path: 'r.json' }],
          },
        },
        null,
        2,
      ),
    );
    writeFileSync(
      resolve(tmp, 'r.json'),
      JSON.stringify([
        {
          id: 1,
          priority: 1,
          action: { type: 'block' },
          condition: { urlFilter: '||a.example.com^' },
        },
        {
          id: 2,
          priority: 1,
          action: { type: 'block' },
          condition: { urlFilter: '|https://b.example.com/p' },
        },
        {
          id: 3,
          priority: 1,
          action: { type: 'block' },
          condition: { urlFilter: 'https://c.example.com/' },
        },
      ]),
    );

    const { rules } = run(tmp);
    const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
    assert.ok(finding, 'all three anchored forms should narrow, emitting a finding');
    const observed = finding.observedPatterns.map((p) => p.replace(/^dnr:/, '')).sort();
    assert.deepEqual(observed, ['a.example.com', 'b.example.com', 'c.example.com']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// Any regexFilter in a rule set → we treat DNR as broad and stay silent.
test('regexFilter in any rule → DNR treated as broad, no narrowing', () => {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-dnr-'));
  try {
    writeFileSync(
      resolve(tmp, 'manifest.json'),
      JSON.stringify(
        {
          manifest_version: 3,
          name: 'regex-dnr',
          version: '0.0.1',
          permissions: ['declarativeNetRequest'],
          host_permissions: ['<all_urls>'],
          declarative_net_request: {
            rule_resources: [{ id: 'r', enabled: true, path: 'r.json' }],
          },
        },
        null,
        2,
      ),
    );
    writeFileSync(
      resolve(tmp, 'r.json'),
      JSON.stringify([
        {
          id: 1,
          priority: 1,
          action: { type: 'block' },
          condition: { urlFilter: '||a.example.com^' },
        },
        {
          id: 2,
          priority: 1,
          action: { type: 'block' },
          condition: { regexFilter: '^https?://ads\\..*' },
        },
      ]),
    );

    const { rules } = run(tmp);
    const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
    assert.equal(finding, undefined, 'regexFilter presence must prevent narrowing');
    const caveat = rules.caveats.find((c) => /regexFilter/i.test(c.message));
    assert.ok(caveat, 'expected caveat citing regexFilter');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
