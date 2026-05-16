import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { analyzeExtensionDir } from '@chrome-review/parser';
import { runRules } from '@chrome-review/rules';

/**
 * Coverage for expanded analyzer behavior: chrome.* / browser.* detection through
 * scope-local aliases, destructuring (single + nested), and module-level
 * re-exports. Each test asserts both that the API was detected AND that
 * the resulting permission finding lands at the expected confidence
 * tier by contract:
 *
 *   - in-file alias / destructure → derivedFrom='local_alias' → HIGH
 *   - cross-module re-export       → derivedFrom='cross_module' → MEDIUM
 *
 * Negative tests guard against the analyzer over-firing: aliases that
 * escape simple top-level-const patterns (function-scoped, let bindings,
 * unrelated identifiers) must NOT silently produce false-positive
 * detections.
 */

function makeExt(files) {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-alias-'));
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
      background: { service_worker: 'bg.js', type: 'module' },
      ...extra,
    },
    null,
    2,
  );

// ---------- in-file scope-local alias ----------

test('local alias: const c = chrome; c.tabs.query(...) → detected, HIGH, derivedFrom=local_alias', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'const c = chrome;\nc.tabs.query({ active: true });\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage, 'expected chrome.tabs.query usage to be detected via alias');
    assert.equal(usage.derivedFrom, 'local_alias');
    const tabs = rules.permissionFindings.find((f) => f.permission === 'tabs');
    assert.equal(tabs?.status, 'declared_and_used');
    assert.equal(tabs?.confidence, 'HIGH');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('local alias chained: const b = browser → b.runtime.* detected as chrome path on browser root', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: [] }),
    'bg.js': "const b = browser;\nb.runtime.getURL('x');\n",
  });
  try {
    const { report } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'browser.runtime.getURL');
    assert.ok(usage, 'expected browser.runtime.getURL via alias');
    assert.equal(usage.derivedFrom, 'local_alias');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- destructuring ----------

test('destructure: const { tabs } = chrome; tabs.query(...) → HIGH derivedFrom=destructure (alias regression)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'const { tabs } = chrome;\ntabs.query({ active: true });\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage, 'expected chrome.tabs.query usage via destructure');
    // regression coverage: destructure-introduced bindings
    // are tagged 'destructure', not 'local_alias'. Tier stays HIGH;
    // only the public derivedFrom enum value changes to faithfully
    // describe HOW the binding was introduced.
    assert.equal(usage.derivedFrom, 'destructure');
    const tabs = rules.permissionFindings.find((f) => f.permission === 'tabs');
    assert.equal(tabs?.confidence, 'HIGH');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('destructure with rename: const { tabs: t } = chrome; t.query(...) → HIGH derivedFrom=destructure (alias regression)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'const { tabs: t } = chrome;\nt.query({ active: true });\n',
  });
  try {
    const { report } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage, 'rename in destructure should still resolve to chrome.tabs.query');
    assert.equal(usage.derivedFrom, 'destructure');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('nested destructure: const { tabs: { query } } = chrome; query(...) → bare-call detected (alias regression)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'const { tabs: { query } } = chrome;\nquery({ active: true });\n',
  });
  try {
    const { report } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage, 'nested destructure leaf used as bare call must resolve');
    assert.equal(usage.namespace, 'tabs');
    assert.equal(usage.derivedFrom, 'destructure');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('multi-binding destructure: const { tabs, runtime } = chrome → both detected', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': "const { tabs, runtime } = chrome;\ntabs.query({});\nruntime.getURL('x');\n",
  });
  try {
    const { report } = analyze(tmp);
    assert.ok(report.apiUsages.find((u) => u.api === 'chrome.tabs.query'));
    assert.ok(report.apiUsages.find((u) => u.api === 'chrome.runtime.getURL'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- chained-from-alias ----------

test('alias-of-alias: const c = chrome; const { tabs } = c → tabs.query() detected', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'const c = chrome;\nconst { tabs } = c;\ntabs.query({});\n',
  });
  try {
    const { report } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage, 'destructure from a previously-aliased identifier must resolve');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('two-step namespace alias: const { tabs } = chrome; const { query } = tabs → query() detected', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'const { tabs } = chrome;\nconst { query } = tabs;\nquery({});\n',
  });
  try {
    const { report } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage, 'two-step destructure should still resolve to chrome.tabs.query');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- cross-module re-export ----------

test('cross-module: helpers.js exports tabs from chrome → importer detected MEDIUM', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': "import { tabs } from './helpers.js';\ntabs.query({});\n",
    'helpers.js': 'export const { tabs } = chrome;\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage, 'cross-module re-exported alias must resolve');
    assert.equal(usage.derivedFrom, 'cross_module');
    const tabs = rules.permissionFindings.find((f) => f.permission === 'tabs');
    assert.equal(tabs?.status, 'declared_and_used');
    assert.equal(
      tabs?.confidence,
      'MEDIUM',
      'cross-module-only evidence should degrade declared_and_used to MEDIUM',
    );
    assert.match(
      tabs?.note ?? '',
      /cross-module/i,
      'permission note should explain why tier was degraded',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('cross-module: helpers.js exports a destructured-renamed chrome alias → MEDIUM', () => {
  // Note the export shape: `export const { tabs: tabsApi } = chrome;`. We
  // can't use `export const tabsApi = chrome.tabs;` for this test because
  // that form contains a direct `chrome.tabs` MemberExpression in
  // helpers.js — the walker correctly detects that as direct evidence,
  // and mixed direct+cross-module evidence stays HIGH (covered by the
  // next test). To exercise the PURE cross-module path we need an export
  // whose RHS doesn't itself surface a chrome.X chain.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': "import { tabsApi } from './helpers.js';\ntabsApi.query({});\n",
    'helpers.js': 'export const { tabs: tabsApi } = chrome;\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage, 'imported destructure-renamed alias should resolve');
    assert.equal(usage.derivedFrom, 'cross_module');
    const tabs = rules.permissionFindings.find((f) => f.permission === 'tabs');
    assert.equal(
      tabs?.confidence,
      'MEDIUM',
      'cross-module-only evidence (no direct chrome.X anywhere) should degrade to MEDIUM',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('cross-module + local: import + direct usage → HIGH wins', () => {
  // When evidence mixes cross-module AND direct chains, the finding stays
  // HIGH — we have at least one HIGH-quality piece of evidence.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': "import { tabs } from './helpers.js';\ntabs.query({});\nchrome.tabs.update(1, {});\n",
    'helpers.js': 'export const { tabs } = chrome;\n',
  });
  try {
    const { rules } = analyze(tmp);
    const tabs = rules.permissionFindings.find((f) => f.permission === 'tabs');
    assert.equal(tabs?.confidence, 'HIGH', 'mixed evidence should retain HIGH');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- negatives: must NOT over-fire ----------

test('regression coverage: function-scoped alias → escape_scope MEDIUM (was NEGATIVE before alias coverage)', () => {
  // before alias coverage this was honest non-detection (no chrome.tabs.query usage
  // emitted). By contract, function-scoped chrome aliases now
  // produce ApiUsage with derivedFrom='escape_scope' and the rules
  // engine degrades the resulting declared_and_used finding to MEDIUM.
  // The binding "escapes" the simple top-level-const model the
  // analyzer trusts at HIGH.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'function f() { const { tabs } = chrome; tabs.query({}); }\nf();\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage, 'function-scoped chrome alias should now be detected');
    assert.equal(usage.derivedFrom, 'escape_scope');
    const tabs = rules.permissionFindings.find((f) => f.permission === 'tabs');
    assert.equal(tabs?.confidence, 'MEDIUM', 'escape_scope-only evidence degrades to MEDIUM');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: top-level let binding → escape_scope MEDIUM (was NEGATIVE before alias coverage)', () => {
  // before alias coverage let bindings of chrome were silently dropped. Per alias regression they
  // now emit ApiUsage tagged escape_scope and the rules engine
  // degrades to MEDIUM. The binding could be reassigned at any point;
  // we trust the syntactic mapping enough to detect but not enough
  // to claim HIGH.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'let { tabs } = chrome;\ntabs.query({});\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage, 'top-level let alias should now be detected');
    assert.equal(usage.derivedFrom, 'escape_scope');
    const tabs = rules.permissionFindings.find((f) => f.permission === 'tabs');
    assert.equal(tabs?.confidence, 'MEDIUM');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: top-level var binding → escape_scope MEDIUM', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'var c = chrome;\nc.tabs.query({});\n',
  });
  try {
    const { report } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.ok(usage);
    assert.equal(usage.derivedFrom, 'escape_scope');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: top-level const wins over function-scope shadow', () => {
  // If a name is bound BOTH at top-level (const, identifier — HIGH)
  // and inside a function (escape_scope), the top-level binding wins
  // when the alias resolution map is built. The function-scope use
  // would still pick up the top-level binding's tag (since alias
  // resolution doesn't track scope) — that's a known limitation.
  // What we DO guarantee: the file's overall finding tier is HIGH
  // because at least one usage carries the local_alias tag.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js':
      'const { tabs } = chrome;\n' +
      'tabs.query({});\n' +
      'function f() { const { tabs } = chrome; tabs.query({ active: true }); }\nf();\n',
  });
  try {
    const { rules } = analyze(tmp);
    const finding = rules.permissionFindings.find((f) => f.permission === 'tabs');
    assert.equal(
      finding?.confidence,
      'HIGH',
      'top-level destructure HIGH wins over function-scope MEDIUM',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('NEGATIVE: unrelated destructure does not produce false detection', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: [] }),
    'bg.js': 'const { tabs } = { tabs: () => 1 };\ntabs();\n',
  });
  try {
    const { report } = analyze(tmp);
    const usages = report.apiUsages.filter((u) => u.namespace === 'tabs');
    assert.equal(usages.length, 0, 'destructuring from a non-chrome object must not trigger');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('NEGATIVE: import from a module that does NOT export a chrome alias is silent', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: [] }),
    'bg.js': "import { tabs } from './helpers.js';\ntabs.query({});\n",
    'helpers.js': 'export const tabs = { query: () => 1 };\n',
  });
  try {
    const { report } = analyze(tmp);
    const usage = report.apiUsages.find((u) => u.api === 'chrome.tabs.query');
    assert.equal(
      usage,
      undefined,
      'imported binding that is not a chrome re-export must not trigger',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- regression coverage: return-escape / object-property-store / rebinding ----------

test('regression case return-escape: function f(){ const c = chrome; c.tabs.query(); return c; } → MEDIUM escape_scope for the in-function usage', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'function f(){ const c = chrome; c.tabs.query({}); return c; }\n' + 'f();\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    const u = report.apiUsages.find((x) => x.api === 'chrome.tabs.query');
    assert.ok(u);
    assert.equal(u.derivedFrom, 'escape_scope');
    const f = rules.permissionFindings.find((x) => x.permission === 'tabs');
    assert.equal(f.status, 'declared_and_used');
    assert.equal(f.confidence, 'MEDIUM');
    assert.doesNotMatch(
      f.note,
      /cross-module re-exported aliases/,
      'escape_scope finding must NOT be labeled cross-module',
    );
    assert.match(
      f.note,
      /escaped the provably-immutable top-level-const model/,
      'escape_scope rationale must describe the escape form',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case object-property store: obj.api = chrome; obj.api.tabs.query() → MEDIUM escape_scope', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'const obj = {};\nobj.api = chrome;\nobj.api.tabs.query({});\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    const u = report.apiUsages.find((x) => x.api === 'chrome.tabs.query');
    assert.ok(u, 'chrome.tabs.query should be detected through the obj.api member alias');
    assert.equal(u.derivedFrom, 'escape_scope');
    const f = rules.permissionFindings.find((x) => x.permission === 'tabs');
    assert.equal(f.confidence, 'MEDIUM');
    assert.doesNotMatch(f.note, /cross-module re-exported aliases/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case object-property store with deeper alias: obj.api = chrome.tabs; obj.api.query() → usage detected via escape-scope prefix match', () => {
  // Prefix-match path specifically: the stored alias is chrome.tabs (two-
  // element path), not chrome (one-element), so readMemberChainViaEscapeMember
  // has to splice correctly. The RESULTING permission-finding tier is
  // HIGH (not MEDIUM) because the assignment's RHS `chrome.tabs` is
  // ALSO a direct MemberExpression visit and emits a `chrome.tabs`
  // usage with derivedFrom='direct'. bestUsageTier picks HIGH — that's
  // the expected mixed-evidence outcome per the existing contract in
  // permission-diff.ts. This test asserts the escape_scope EMISSION is
  // present; the all-escape-only MEDIUM-tier behavior is exercised by
  // the preceding simpler fixture.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'const obj = {};\nobj.api = chrome.tabs;\nobj.api.query({});\n',
  });
  try {
    const { report } = analyze(tmp);
    const queryUsage = report.apiUsages.find(
      (x) => x.api === 'chrome.tabs.query' && x.derivedFrom === 'escape_scope',
    );
    assert.ok(
      queryUsage,
      'chrome.tabs.query should resolve through obj.api -> chrome.tabs prefix with derivedFrom=escape_scope',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case rebinding: let c = chrome; c.tabs.query(); c = somethingElse; → MEDIUM escape_scope (top-level let)', () => {
  // Top-level `let` already flows through escapeAliases (collectEscapeScopeAliases).
  // The explicit reassignment is the documented escape-form signal.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'let c = chrome;\nc.tabs.query({});\nc = { different: true };\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    const u = report.apiUsages.find((x) => x.api === 'chrome.tabs.query');
    assert.equal(u.derivedFrom, 'escape_scope');
    const f = rules.permissionFindings.find((x) => x.permission === 'tabs');
    assert.equal(f.confidence, 'MEDIUM');
    assert.doesNotMatch(f.note, /cross-module re-exported aliases/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case rebinding demotion: const c = chrome + reassignment elsewhere → alias demoted to escape_scope', () => {
  // `const c = chrome` would normally be HIGH (top-level local_alias).
  // `c = x` would fail at runtime (const reassignment is a TypeError),
  // but static analysis can still SEE the AssignmentExpression and the
  // rebinding rule is: if the identifier is EVER an LHS of `=`,
  // demote to escape_scope. The conservative posture (flag the unsafe
  // shape) is what the review asked for.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'const c = chrome;\nc.tabs.query({});\nc = { rebound: true };\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    const u = report.apiUsages.find((x) => x.api === 'chrome.tabs.query');
    assert.equal(
      u.derivedFrom,
      'escape_scope',
      'alias should be demoted from local_alias to escape_scope when LHS-reassigned',
    );
    const f = rules.permissionFindings.find((x) => x.permission === 'tabs');
    assert.equal(f.confidence, 'MEDIUM');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case rationale: cross-module ALONE still produces the cross-module note (no regression)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': "import { tabs } from './helpers.js';\ntabs.query({});\n",
    'helpers.js': 'export const { tabs } = chrome;\n',
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.permissionFindings.find((x) => x.permission === 'tabs');
    assert.equal(f.confidence, 'MEDIUM');
    assert.match(f.note, /cross-module re-exported aliases/);
    assert.doesNotMatch(
      f.note,
      /escaped the provably-immutable top-level-const model/,
      'cross_module-only evidence must NOT be labeled escape_scope',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- regression coverage: returned-alias escape (returned-alias rule) ----------

test('regression case return-escape: function f(){ const c = chrome; return c; } const x = f(); x.tabs.query({}) → escape_scope (form=return_escape)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js':
      'function f() { const c = chrome; return c; }\n' + 'const x = f();\n' + 'x.tabs.query({});\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    const u = report.apiUsages.find((x) => x.api === 'chrome.tabs.query');
    assert.ok(u, 'returned-alias should flow chrome.tabs.query through f()');
    assert.equal(u.derivedFrom, 'escape_scope');
    assert.equal(u.escapeForm, 'return_escape');
    const f = rules.permissionFindings.find((x) => x.permission === 'tabs');
    assert.equal(f.confidence, 'MEDIUM');
    assert.match(f.note, /form: return_escape/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case return-escape via destructure: function f(){ const { tabs } = chrome; return tabs; } const t = f(); t.query({}) → escape_scope', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js':
      'function f() { const { tabs } = chrome; return tabs; }\n' +
      'const t = f();\n' +
      't.query({});\n',
  });
  try {
    const { report } = analyze(tmp);
    const u = report.apiUsages.find((x) => x.api === 'chrome.tabs.query');
    assert.ok(u, 'returned chrome.tabs should surface as chrome.tabs.query on t.query()');
    assert.equal(u.derivedFrom, 'escape_scope');
    assert.equal(u.escapeForm, 'return_escape');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case return-escape NEGATIVE: conditional return does NOT track alias (no false alias, no silent miss — the usage simply is not emitted)', () => {
  // Two different return paths: one returns chrome, the other returns a
  // non-chrome value. Per the returned-alias rule spec the alias is ONLY tracked
  // when every return resolves to the same chrome path. This fixture
  // has mismatched returns, so f() is not recorded as a returning
  // function; x.tabs.query() produces no ApiUsage.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js':
      'function f(flag) {\n' +
      '  if (flag) return chrome;\n' +
      '  return null;\n' +
      '}\n' +
      'const x = f(true);\n' +
      'x.tabs.query({});\n',
  });
  try {
    const { report } = analyze(tmp);
    const u = report.apiUsages.find((x) => x.api === 'chrome.tabs.query');
    assert.equal(u, undefined, 'mismatched conditional returns → no alias tracked');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case return-escape NEGATIVE: returned value used without variable assignment is not tracked (out of scope for this release)', () => {
  // `f().tabs.query({})` — the result is used inline, not assigned
  // to a new binding. returned-alias rule narrowly scopes detection to the
  // `const x = f();` pattern; this shape is honest non-detection.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'function f() { const c = chrome; return c; }\n' + 'f().tabs.query({});\n',
  });
  try {
    const { report } = analyze(tmp);
    const u = report.apiUsages.find((x) => x.api === 'chrome.tabs.query');
    assert.equal(
      u,
      undefined,
      'inline use of f() without a variable assignment is out of regression case scope',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage NEGATIVE: cross-function returned-alias dataflow is not traced', () => {
  // regression coverage closes an overclaim: WEEK_1_DONE.md said
  // every returned-alias limitation was pinned by a negative test. This is the
  // one that wasn't — the helper-call chain. `g()` returns chrome
  // via `f()`; a callsite binding `const x = g()` would need the
  // collector to trace through `f` to recognize that `g`'s return
  // value is a chrome path. The collector intentionally does not
  // cross function boundaries this way (returned-alias rule is same-module,
  // direct-return only), so `x.tabs.query()` produces no ApiUsage.
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js':
      'function f() { const c = chrome; return c; }\n' +
      'function g() { return f(); }\n' +
      'const x = g();\n' +
      'x.tabs.query({});\n',
  });
  try {
    const { report } = analyze(tmp);
    const u = report.apiUsages.find((x) => x.api === 'chrome.tabs.query');
    assert.equal(
      u,
      undefined,
      'cross-function return chains (g returning f()) are out of returned-alias rule scope; ' +
        'honest non-detection. If this ever starts emitting a usage, the returned-alias scope has widened ' +
        'and the roadmap future-work entry should move from future-work candidates into a landed section.',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- regression coverage: per-form escape_scope rationale ----------

test('regression case rationale names form: top_level_let', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'let c = chrome;\nc.tabs.query({});\n',
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.permissionFindings.find((x) => x.permission === 'tabs');
    assert.equal(f.confidence, 'MEDIUM');
    assert.match(f.note, /form: top_level_let/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case rationale names form: function_scope', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'function f(){ const c = chrome; c.tabs.query({}); }\nf();\n',
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.permissionFindings.find((x) => x.permission === 'tabs');
    assert.equal(f.confidence, 'MEDIUM');
    assert.match(f.note, /form: function_scope/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case rationale names form: object_property_store', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js': 'const obj = {};\nobj.api = chrome;\nobj.api.tabs.query({});\n',
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.permissionFindings.find((x) => x.permission === 'tabs');
    assert.equal(f.confidence, 'MEDIUM');
    assert.match(f.note, /form: object_property_store/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression case rationale lists multiple forms when evidence mixes forms', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ permissions: ['tabs'] }),
    'bg.js':
      'let c = chrome;\n' + // top_level_let
      'c.tabs.query({});\n' +
      'const obj = {};\n' +
      'obj.api = chrome;\n' + // object_property_store
      'obj.api.tabs.create({});\n',
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.permissionFindings.find((x) => x.permission === 'tabs');
    assert.equal(f.confidence, 'MEDIUM');
    assert.match(
      f.note,
      /forms: .*top_level_let.*object_property_store|object_property_store.*top_level_let/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
