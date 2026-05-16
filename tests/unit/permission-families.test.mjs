import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { analyzeExtensionDir } from '@chrome-review/parser';
import { runRules } from '@chrome-review/rules';

/**
 * Permission family expansion.
 *
 * Each new family gets one positive (declared + chrome.X.* usage → HIGH
 * declared_and_used) and one negative (declared but no usage → LOW
 * declared_no_evidence) test, except where the family is explicitly
 * "partial" (clipboardRead/clipboardWrite have no chrome.* surface; real
 * usage is via navigator.clipboard) or "declarative-only"
 * (unlimitedStorage has no API).
 */

function makeExt(files) {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-perm-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = resolve(tmp, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  return tmp;
}

function analyze(tmp) {
  const { report, extras } = analyzeExtensionDir(tmp);
  const rules = runRules(report, extras.preliminaryRemoteFindings);
  return { report, rules };
}

const baseManifest = (extra = {}) =>
  JSON.stringify(
    {
      manifest_version: 3,
      name: 't',
      version: '0.0.1',
      background: { service_worker: 'bg.js' },
      ...extra,
    },
    null,
    2,
  );

function permFinding(rules, name) {
  return rules.permissionFindings.find((f) => f.permission === name);
}

// ---------- standard family pattern: each gets positive + negative ----------

const STANDARD_FAMILIES = [
  // [permissionName, sample chrome.* call snippet]
  ['webRequest', "chrome.webRequest.onBeforeRequest.addListener(() => {}, {urls:['*://*/*']});"],
  [
    'offscreen',
    "chrome.offscreen.createDocument({url: 'off.html', reasons:['BLOBS'], justification:''});",
  ],
  ['management', 'chrome.management.getAll(() => {});'],
  ['topSites', 'chrome.topSites.get(() => {});'],
  ['tts', "chrome.tts.speak('hello');"],
  ['tabGroups', 'chrome.tabGroups.query({}, () => {});'],
  ['debugger', "chrome.debugger.attach({tabId: 1}, '1.3', () => {});"],
];

for (const [name, snippet] of STANDARD_FAMILIES) {
  test(`${name}: declared + chrome.${name}.* usage → declared_and_used HIGH`, () => {
    const tmp = makeExt({
      'manifest.json': baseManifest({ permissions: [name] }),
      'bg.js': `${snippet}\n`,
    });
    try {
      const { rules } = analyze(tmp);
      const f = permFinding(rules, name);
      assert.ok(f, `expected ${name} permission finding`);
      assert.equal(f.status, 'declared_and_used');
      assert.equal(f.confidence, 'HIGH');
      assert.ok(f.evidence.length > 0, `${name} should have evidence`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test(`${name}: declared but no usage → declared_no_evidence LOW`, () => {
    const tmp = makeExt({
      'manifest.json': baseManifest({ permissions: [name] }),
      'bg.js': "console.log('no chrome usage here');\n",
    });
    try {
      const { rules } = analyze(tmp);
      const f = permFinding(rules, name);
      assert.ok(f, `expected ${name} finding even with no usage`);
      assert.equal(f.status, 'declared_no_evidence');
      assert.equal(f.confidence, 'LOW');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

// ---------- webRequest informational note (MV3 deprecation) ----------

test('webRequest: declared_and_used note mentions MV3 webRequestBlocking deprecation', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['webRequest'] }),
    'bg.js': "chrome.webRequest.onBeforeRequest.addListener(() => {}, {urls:['*://*/*']});\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = permFinding(rules, 'webRequest');
    assert.ok(f);
    assert.match(
      f.note,
      /webRequestBlocking|deprecated|declarativeNetRequest/i,
      'webRequest note should mention the MV3 blocking deprecation',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- partial families: clipboardRead / clipboardWrite ----------

test('clipboardRead: declared → declared_manifest_wired LOW with partial-coverage note', () => {
  // Tier rationale : clipboardRead has no chrome.* surface area.
  // Real reads go via navigator.clipboard.readText() or
  // document.execCommand('paste'). We don't statically inspect those,
  // so absence of a chrome.* call is NOT evidence of non-use. Honest
  // partial coverage: declared_manifest_wired at LOW with a note.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['clipboardRead'] }),
    'bg.js': "console.log('no chrome.* here');\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = permFinding(rules, 'clipboardRead');
    assert.ok(f, 'clipboardRead must produce a finding when declared');
    assert.equal(f.status, 'declared_manifest_wired');
    assert.equal(f.confidence, 'LOW');
    assert.match(f.note, /navigator\.clipboard|partial/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('clipboardWrite: declared → declared_manifest_wired LOW with partial-coverage note', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['clipboardWrite'] }),
    'bg.js': "console.log('no chrome.* here');\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = permFinding(rules, 'clipboardWrite');
    assert.ok(f);
    assert.equal(f.status, 'declared_manifest_wired');
    assert.equal(f.confidence, 'LOW');
    assert.match(f.note, /navigator\.clipboard|partial/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- declarative-only: unlimitedStorage ----------

test('unlimitedStorage: declared, no chrome.* surface → declared_manifest_wired LOW (NOT no_evidence)', () => {
  // Tier rationale : unlimitedStorage has NO chrome.* API.
  // Declaring it lifts the storage quota. We MUST NOT report
  // declared_no_evidence — that would be misleading. The right shape is
  // declared_manifest_wired with a LOW tier and a note explaining why
  // there is nothing to "use".
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['unlimitedStorage'] }),
    'bg.js': "console.log('declarative only');\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = permFinding(rules, 'unlimitedStorage');
    assert.ok(f);
    assert.equal(
      f.status,
      'declared_manifest_wired',
      'declarative-only permissions must NOT be reported as declared_no_evidence',
    );
    assert.equal(f.confidence, 'LOW');
    assert.match(f.note, /declarative|no chrome\.\* API/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- undeclared usage of new families is HIGH undeclared_but_used ----------

test('undeclared chrome.management.* usage → undeclared_but_used HIGH', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: [] }),
    'bg.js': 'chrome.management.getAll(() => {});\n',
  });
  try {
    const { rules } = analyze(tmp);
    const f = permFinding(rules, 'management');
    assert.ok(f);
    assert.equal(f.status, 'undeclared_but_used');
    assert.equal(f.confidence, 'HIGH');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('undeclared chrome.debugger.* usage → undeclared_but_used HIGH', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: [] }),
    'bg.js': "chrome.debugger.attach({tabId:1}, '1.3', () => {});\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = permFinding(rules, 'debugger');
    assert.ok(f);
    assert.equal(f.status, 'undeclared_but_used');
    assert.equal(f.confidence, 'HIGH');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
