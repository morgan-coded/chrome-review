import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { analyzeExtensionDir } from '@chrome-review/parser';
import { runRules } from '@chrome-review/rules';

/**
 * CommonJS require() resolution.
 *
 * The analyzer must resolve literal-argument require('./foo') so that
 * chrome.* usage in CJS-required modules is detected, and must emit a
 * LOW-confidence UnresolvedReference for non-literal require(varName)
 * patterns rather than silently dropping them.
 *
 * Cross-module alias propagation through CJS exports is also covered:
 *   helpers.js: module.exports = chrome  /  module.exports.tabs = chrome.tabs  /  exports.tabs = chrome.tabs
 *   bg.js:     const X = require('./helpers')  /  const { tabs } = require('./helpers')
 */

function makeExt(files) {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-cjs-'));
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

// ---------- positive: literal CJS require ----------

test('literal require: const helpers = require("./helpers"); helpers code walked', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['storage'] }),
    'bg.js': "const helpers = require('./helpers.js');\nhelpers.go();\n",
    'helpers.js': 'function go() { chrome.storage.local.set({k: 1}); }\nmodule.exports = { go };\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    assert.ok(
      report.scannedFiles.includes('helpers.js'),
      `helpers.js should have been walked via CJS require; scanned: ${report.scannedFiles.join(', ')}`,
    );
    const storage = rules.permissionFindings.find((f) => f.permission === 'storage');
    assert.equal(storage?.status, 'declared_and_used');
    assert.equal(storage?.confidence, 'HIGH', 'direct chrome.storage in helpers.js → HIGH');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('literal require, deep: function-scoped require("./mod") still queues mod', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['alarms'] }),
    'bg.js': "function init() { const m = require('./mod.js'); m.start(); }\ninit();\n",
    'mod.js':
      "function start() { chrome.alarms.create('t', { periodInMinutes: 1 }); }\nmodule.exports = { start };\n",
  });
  try {
    const { report, rules } = analyze(tmp);
    assert.ok(
      report.scannedFiles.includes('mod.js'),
      'function-body require should still discover the module file',
    );
    const alarms = rules.permissionFindings.find((f) => f.permission === 'alarms');
    assert.equal(alarms?.status, 'declared_and_used');
    assert.equal(alarms?.confidence, 'HIGH');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- negative: non-literal require produces LOW unresolved ----------

test('NEGATIVE: non-literal require(varName) produces LOW unresolved (not silent drop)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "const name = './mod';\nconst m = require(name);\nconsole.log(m);\n",
  });
  try {
    const { report } = analyze(tmp);
    const unresolved = report.unresolved.find(
      (u) =>
        u.reason === 'dynamic_import_non_literal' &&
        u.from.file === 'bg.js' &&
        /CJS require\(\) with non-literal specifier/i.test(u.message ?? ''),
    );
    assert.ok(
      unresolved,
      'non-literal require() must produce a non_literal unresolved record with explanatory message',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('NEGATIVE: require(`prefix${x}`) (template with interpolation) → LOW unresolved', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "const x = 'mod';\nconst m = require(`./${x}.js`);\nconsole.log(m);\n",
  });
  try {
    const { report } = analyze(tmp);
    const unresolved = report.unresolved.find(
      (u) => u.reason === 'dynamic_import_non_literal' && /CJS require/i.test(u.message ?? ''),
    );
    assert.ok(unresolved, 'template-literal require must be flagged');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- regression coverage: bare module specifier ----------

test('regression coverage: bare CJS require("left-pad") → LOW unresolved (was silent drop before bare-import notes)', () => {
  // Before bare-import notes, a bare module specifier was silently dropped. The analyzer
  // now narrows the contract: bare specifiers are
  // recorded as bare_module_specifier_not_resolved (LOW) with a
  // message pointing the user at node_modules to audit manually. We
  // do NOT implement node_modules resolution — that would be a
  // significant feature.
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "const lp = require('left-pad');\nconsole.log(lp(1, 2));\n",
  });
  try {
    const { report } = analyze(tmp);
    const unresolved = report.unresolved.find(
      (u) => u.reason === 'bare_module_specifier_not_resolved' && u.specifier === 'left-pad',
    );
    assert.ok(
      unresolved,
      'expected a bare_module_specifier_not_resolved record for require("left-pad")',
    );
    assert.match(unresolved.message ?? '', /node_modules/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: scoped CJS require("@scope/pkg") → LOW unresolved', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "const x = require('@chrome-review/types');\nconsole.log(x);\n",
  });
  try {
    const { report } = analyze(tmp);
    const unresolved = report.unresolved.find(
      (u) =>
        u.reason === 'bare_module_specifier_not_resolved' && u.specifier === '@chrome-review/types',
    );
    assert.ok(unresolved, 'scoped bare specifier should also be flagged');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: function-scope require("pkg") still flagged via collectCjsRequires', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "function init() { return require('lodash'); }\ninit();\n",
  });
  try {
    const { report } = analyze(tmp);
    const unresolved = report.unresolved.find(
      (u) => u.reason === 'bare_module_specifier_not_resolved' && u.specifier === 'lodash',
    );
    assert.ok(unresolved, 'bare specifier inside function body must also be flagged');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- negative: missing literal target produces unresolved_path ----------

test('NEGATIVE: require("./does-not-exist") → unresolved_path', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "const m = require('./does-not-exist.js');\nconsole.log(m);\n",
  });
  try {
    const { report } = analyze(tmp);
    const unresolved = report.unresolved.find(
      (u) =>
        u.reason === 'unresolved_path' &&
        u.specifier === './does-not-exist.js' &&
        /CJS require/i.test(u.message ?? ''),
    );
    assert.ok(unresolved, 'missing-target literal require should still be flagged honestly');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- mixed ESM + CJS ----------

test('mixed ESM + CJS in same project: both walked, both contribute evidence', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      permissions: ['storage', 'alarms'],
      background: { service_worker: 'bg.js', type: 'module' },
    }),
    'bg.js': "import './esm.js';\nconst c = require('./cjs.js');\nc.kick();\n",
    'esm.js': 'chrome.storage.local.set({ a: 1 });\n',
    'cjs.js': "function kick() { chrome.alarms.create('a', {}); }\nmodule.exports = { kick };\n",
  });
  try {
    const { report, rules } = analyze(tmp);
    assert.ok(report.scannedFiles.includes('esm.js'), 'ESM-imported file walked');
    assert.ok(report.scannedFiles.includes('cjs.js'), 'CJS-required file walked');
    const storage = rules.permissionFindings.find((f) => f.permission === 'storage');
    const alarms = rules.permissionFindings.find((f) => f.permission === 'alarms');
    assert.equal(storage?.confidence, 'HIGH');
    assert.equal(alarms?.confidence, 'HIGH');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- CJS cross-module alias: module.exports = chrome ----------

test('cross-module CJS: module.exports = chrome → const X = require → X.tabs.* MEDIUM', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': "const c = require('./helpers.js');\nc.tabs.query({});\n",
    'helpers.js': 'module.exports = chrome;\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage, 'cross-module CJS alias for whole chrome should resolve');
    assert.equal(usage.derivedFrom, 'cross_module');
    const tabs = rules.permissionFindings.find((f) => f.permission === 'tabs');
    assert.equal(tabs?.confidence, 'MEDIUM');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('cross-module CJS: exports.tabs = chrome.tabs → destructured require → MEDIUM', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': "const { tabs } = require('./helpers.js');\ntabs.query({});\n",
    // Note: this contains a direct `chrome.tabs` MemberExpression in helpers.js,
    // which will be detected as direct evidence (HIGH). Mixed → HIGH wins. We
    // assert that the cross-module path is at least DETECTED but the overall
    // tier is HIGH because of mixed evidence.
    'helpers.js': 'exports.tabs = chrome.tabs;\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    const crossModule = report.apiUsages.find(
      (u) => u.api === 'chrome.tabs.query' && u.derivedFrom === 'cross_module',
    );
    assert.ok(crossModule, 'cross-module CJS alias should produce a cross_module usage');
    const tabs = rules.permissionFindings.find((f) => f.permission === 'tabs');
    assert.equal(tabs?.status, 'declared_and_used');
    assert.equal(
      tabs?.confidence,
      'HIGH',
      'mixed direct (in helpers) + cross-module (in bg) → HIGH wins',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('cross-module CJS pure: module.exports = { tabs: chrome.tabs }; ... → MEDIUM only', () => {
  // Avoid emitting direct chrome.tabs in helpers — wait, this DOES contain
  // chrome.tabs. To get a pure cross-module case for CJS we'd need to
  // destructure on the export side too: `const { tabs } = chrome;
  // module.exports = { tabs };`. Let me write that.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': "const { tabs } = require('./helpers.js');\ntabs.query({});\n",
    'helpers.js': 'const { tabs } = chrome;\nmodule.exports = { tabs };\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage, 'cross-module CJS via destructured export');
    assert.equal(usage.derivedFrom, 'cross_module');
    const tabs = rules.permissionFindings.find((f) => f.permission === 'tabs');
    assert.equal(
      tabs?.confidence,
      'MEDIUM',
      'cross-module-only evidence → MEDIUM (no direct chrome.X chain anywhere)',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- duplicate require dedupe ----------

test('require() called twice in same file → file walked exactly once', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['storage'] }),
    'bg.js': "const a = require('./mod.js');\nconst b = require('./mod.js');\na.run(); b.run();\n",
    'mod.js': 'function run() { chrome.storage.local.set({}); }\nmodule.exports = { run };\n',
  });
  try {
    const { report } = analyze(tmp);
    const occurrences = report.scannedFiles.filter((f) => f === 'mod.js').length;
    assert.equal(occurrences, 1, 'mod.js must appear at most once in scannedFiles');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
