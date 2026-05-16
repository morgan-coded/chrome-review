import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { analyzeExtensionDir } from '@chrome-review/parser';
import { runRules } from '@chrome-review/rules';

/**
 * Host-scope observed-signal widening.
 *
 * Network URL literals (fetch / XHR.open / WebSocket / EventSource /
 * sendBeacon / importScripts) now contribute to observed scope alongside
 * content_scripts.matches and DNR rule resources. The host-scope rule's
 * tier becomes data-driven:
 *
 *   - 0–2 distinct observed hosts under a broad declaration →
 *     strictly_broader_declared → MEDIUM.
 *   - ≥3 distinct observed hosts → partially_broader_declared → LOW.
 *   - activeTab + scripting drops one tier (MEDIUM→LOW; LOW already +
 *     activeTab/scripting → suppressed).
 *
 * Each network mechanism (fetch, XHR, WebSocket, EventSource,
 * sendBeacon, importScripts) is exercised separately. Template literals
 * with literal prefix contribute. Fully-dynamic URLs are honest non-
 * detection.
 */

function makeExt(files) {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-hs2-'));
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

// ---------- per-mechanism literal collection ----------

test('fetch literal contributes to networkUrlLiterals + host-scope observed', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['<all_urls>'] }),
    'bg.js': "fetch('https://api.example.com/v1/things');\n",
  });
  try {
    const { report, rules } = analyze(tmp);
    assert.ok(
      report.networkUrlLiterals.some(
        (l) => l.mechanism === 'fetch' && l.url === 'https://api.example.com/v1/things',
      ),
    );
    const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
    assert.ok(finding, 'broad declared + 1 narrow network signal → MEDIUM finding');
    assert.equal(finding.confidence, 'MEDIUM');
    assert.ok(finding.observedPatterns.includes('net:api.example.com'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('XHR open: second arg is the URL — recorded with mechanism=xhr_open', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['<all_urls>'] }),
    'bg.js':
      "const xhr = new XMLHttpRequest();\nxhr.open('GET', 'https://xhr.example.com/data');\n",
  });
  try {
    const { report } = analyze(tmp);
    assert.ok(
      report.networkUrlLiterals.some(
        (l) => l.mechanism === 'xhr_open' && l.url === 'https://xhr.example.com/data',
      ),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('new WebSocket(url) → mechanism=websocket; new EventSource(url) → eventsource', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['<all_urls>'] }),
    'bg.js':
      "new WebSocket('wss://ws.example.com/socket');\nnew EventSource('https://sse.example.com/stream');\n",
  });
  try {
    const { report } = analyze(tmp);
    const ws = report.networkUrlLiterals.find((l) => l.mechanism === 'websocket');
    const es = report.networkUrlLiterals.find((l) => l.mechanism === 'eventsource');
    assert.ok(ws);
    assert.equal(ws.url, 'wss://ws.example.com/socket');
    assert.ok(es);
    assert.equal(es.url, 'https://sse.example.com/stream');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('navigator.sendBeacon(url, body) → mechanism=send_beacon', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['<all_urls>'] }),
    'bg.js': "navigator.sendBeacon('https://beacon.example.com/log', 'data');\n",
  });
  try {
    const { report } = analyze(tmp);
    assert.ok(
      report.networkUrlLiterals.some(
        (l) => l.mechanism === 'send_beacon' && l.url === 'https://beacon.example.com/log',
      ),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('importScripts(url1, url2) — multi-arg, one record per literal URL', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['<all_urls>'] }),
    'bg.js': "importScripts('https://a.example.com/x.js', 'https://b.example.com/y.js');\n",
  });
  try {
    const { report } = analyze(tmp);
    const records = report.networkUrlLiterals.filter((l) => l.mechanism === 'import_scripts');
    assert.equal(records.length, 2);
    const urls = records.map((r) => r.url).sort();
    assert.deepEqual(urls, ['https://a.example.com/x.js', 'https://b.example.com/y.js']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('template literal with literal prefix → urlPrefix recorded; host extractable', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['<all_urls>'] }),
    'bg.js': "const v='1';\nfetch(`https://api.example.com/v${v}/things`);\n",
  });
  try {
    const { report, rules } = analyze(tmp);
    const lit = report.networkUrlLiterals.find((l) => l.mechanism === 'fetch');
    assert.ok(lit);
    assert.equal(lit.urlPrefix, 'https://api.example.com/v');
    // Host should still feed observed scope.
    const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
    assert.ok(finding);
    assert.ok(finding.observedPatterns.some((p) => p === 'net:api.example.com'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: variable-arg fetch produces no NetworkUrlLiteral but DOES emit a LOW unresolved note', () => {
  // before dynamic-url notes this case was a silent drop. after dynamic-url notes it stays out of
  // networkUrlLiterals (variable URLs aren't usable for host-scope
  // narrowing) but DOES produce a dynamic_network_url_non_literal
  // unresolved record so the user knows the call exists.
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['<all_urls>'] }),
    'bg.js': "const u = getUrl();\nfetch(u);\nfunction getUrl(){return 'https://x.com';}\n",
  });
  try {
    const { report, rules } = analyze(tmp);
    const fetches = report.networkUrlLiterals.filter((l) => l.mechanism === 'fetch');
    assert.equal(fetches.length, 0, 'variable-URL fetch must NOT pollute networkUrlLiterals');
    const note = report.unresolved.find(
      (u) =>
        u.reason === 'dynamic_network_url_non_literal' && /fetch.*variable/i.test(u.message ?? ''),
    );
    assert.ok(
      note,
      'expected a dynamic_network_url_non_literal unresolved record for fetch(varName)',
    );
    // host-scope echoes it as a caveat.
    const caveat = rules.caveats.find((c) => /dynamic URL.*variable/i.test(c.message));
    assert.ok(caveat, 'host-scope rule should echo the dynamic URL note as a caveat');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: template literal with no host in prefix → LOW unresolved (NOT a urlPrefix contribution)', () => {
  // `https://${host}/x` has only `https://` as static prefix — no
  // host. before dynamic-url notes we recorded urlPrefix='https://' (useless). after dynamic-url notes
  // we emit a dynamic_network_url_non_literal note instead and the
  // host-scope rule does NOT use this site for narrowing.
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['<all_urls>'] }),
    'bg.js': "const host='x.com';\nfetch(`https://${host}/path`);\n",
  });
  try {
    const { report, rules } = analyze(tmp);
    assert.equal(
      report.networkUrlLiterals.filter((l) => l.mechanism === 'fetch').length,
      0,
      'host-less template prefix must NOT enter networkUrlLiterals',
    );
    const note = report.unresolved.find(
      (u) =>
        u.reason === 'dynamic_network_url_non_literal' && /template_no_host/i.test(u.message ?? ''),
    );
    assert.ok(note, 'expected a dynamic_network_url_non_literal record for template-with-no-host');
    // The host-scope rule must not treat this as observed scope.
    const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
    if (finding) {
      assert.ok(
        !finding.observedPatterns.some((p) => p === 'net:'),
        'observed patterns must not include the empty "net:" prefix',
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: template literal WITH host in prefix DOES contribute', () => {
  // `https://api.example.com/${path}` — host is in the static prefix,
  // contribute api.example.com as observed scope (already worked
  // before dynamic-url notes; this is a regression guard now that the gating regex is
  // tighter).
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['<all_urls>'] }),
    'bg.js': "const path='/v1';\nfetch(`https://api.example.com${path}/things`);\n",
  });
  try {
    const { report, rules } = analyze(tmp);
    const lit = report.networkUrlLiterals.find((l) => l.mechanism === 'fetch');
    assert.ok(lit);
    assert.equal(lit.urlPrefix, 'https://api.example.com');
    const finding = rules.hostScopeFindings.find((f) => f.kind === 'overbroad_host_permission');
    assert.ok(finding);
    assert.ok(finding.observedPatterns.some((p) => p === 'net:api.example.com'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: executeScript call with tabId target → LOW caveat, no scope contribution', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      permissions: ['scripting'],
      host_permissions: ['<all_urls>'],
    }),
    'bg.js': "chrome.scripting.executeScript({ target: { tabId: 1 }, files: ['cs.js'] });\n",
  });
  try {
    const { report, rules } = analyze(tmp);
    assert.equal(report.executeScriptInjections.length, 1);
    // host-scope should emit a caveat noting the call site can't be
    // used to justify host_permissions.
    const caveat = rules.caveats.find(
      (c) =>
        /chrome\.scripting\.executeScript/i.test(c.message) &&
        /cannot statically infer the injection URL pattern/i.test(c.message),
    );
    assert.ok(caveat, 'expected an executeScript caveat from the host-scope rule');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: legacy chrome.tabs.executeScript also produces a host-scope caveat', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['<all_urls>'] }),
    'bg.js': "chrome.tabs.executeScript(5, { file: 'cs.js' });\n",
  });
  try {
    const { rules } = analyze(tmp);
    const caveat = rules.caveats.find(
      (c) =>
        /chrome\.tabs\.executeScript/i.test(c.message) &&
        /cannot statically infer/i.test(c.message),
    );
    assert.ok(caveat, 'expected a tabs_legacy executeScript caveat');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- tier rule: strictly_broader vs partially_broader ----------

test('strictly_broader: broad declared + 1 distinct observed host → MEDIUM', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['<all_urls>'] }),
    'bg.js': "fetch('https://api.example.com/x');\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.hostScopeFindings.find((x) => x.kind === 'overbroad_host_permission');
    assert.ok(f);
    assert.equal(f.confidence, 'MEDIUM');
    assert.match(f.explanation, /strictly broader/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('partially_broader: broad declared + ≥3 distinct observed hosts → LOW', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['<all_urls>'] }),
    'bg.js':
      "fetch('https://a.example.com/x');\n" +
      "fetch('https://b.example.com/y');\n" +
      "fetch('https://c.example.com/z');\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.hostScopeFindings.find((x) => x.kind === 'overbroad_host_permission');
    assert.ok(f);
    assert.equal(f.confidence, 'LOW');
    assert.match(f.explanation, /partially explained|distinct observed/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('activeTab+scripting + partially_broader (3 hosts) → finding suppressed', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      permissions: ['activeTab', 'scripting'],
      host_permissions: ['<all_urls>'],
    }),
    'bg.js':
      "fetch('https://a.example.com/x');\n" +
      "fetch('https://b.example.com/y');\n" +
      "fetch('https://c.example.com/z');\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.hostScopeFindings.find((x) => x.kind === 'overbroad_host_permission');
    assert.equal(
      f,
      undefined,
      'activeTab+scripting on top of partially_broader (LOW) → suppressed entirely',
    );
    const caveat = rules.caveats.find((c) => /fully justify/i.test(c.message));
    assert.ok(caveat, 'expected an explanatory caveat for the suppression');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('activeTab+scripting + strictly_broader (1 host) → LOW (not suppressed, downgraded)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      permissions: ['activeTab', 'scripting'],
      host_permissions: ['<all_urls>'],
    }),
    'bg.js': "fetch('https://api.example.com/x');\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.hostScopeFindings.find((x) => x.kind === 'overbroad_host_permission');
    assert.ok(f);
    assert.equal(f.confidence, 'LOW');
    assert.match(f.explanation, /activeTab and scripting/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('mixed sources: CS + DNR + network all contribute to evidence-host count', () => {
  const tmp = makeExt({
    'manifest.json': JSON.stringify(
      {
        manifest_version: 3,
        name: 't',
        version: '0.0.1',
        permissions: ['declarativeNetRequest'],
        host_permissions: ['<all_urls>'],
        content_scripts: [{ matches: ['https://cs1.example.com/*'], js: ['cs.js'] }],
        background: { service_worker: 'bg.js', type: 'module' },
        declarative_net_request: {
          rule_resources: [{ id: 'r', enabled: true, path: 'rules.json' }],
        },
      },
      null,
      2,
    ),
    'cs.js': '// nothing\n',
    'bg.js': "fetch('https://net1.example.com/x');\nfetch('https://net2.example.com/y');\n",
    'rules.json': JSON.stringify([
      {
        id: 1,
        priority: 1,
        action: { type: 'block' },
        condition: { urlFilter: '||dnr1.example.com^' },
      },
    ]),
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.hostScopeFindings.find((x) => x.kind === 'overbroad_host_permission');
    assert.ok(f);
    // Distinct hosts: cs1.example.com (from CS) + dnr1.example.com (DNR)
    // + net1.example.com + net2.example.com = 4 distinct → partially → LOW.
    assert.equal(f.confidence, 'LOW');
    assert.ok(f.observedPatterns.some((p) => p === 'https://cs1.example.com/*'));
    assert.ok(f.observedPatterns.some((p) => p === 'dnr:dnr1.example.com'));
    assert.ok(f.observedPatterns.some((p) => p === 'net:net1.example.com'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- regression: no broad declared → no finding ----------

test('NEGATIVE: narrow declared host_permissions → no finding regardless of network literals', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['https://api.example.com/*'] }),
    'bg.js': "fetch('https://api.example.com/x');\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.hostScopeFindings.find((x) => x.kind === 'overbroad_host_permission');
    assert.equal(f, undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- regression coverage: host-scope consumes partiallyAnalyzedFiles ----------

// A long, minified-looking line with a chrome.* call that would normally
// provide observed-scope evidence. NO sourceMappingURL comment — parser
// classifies the file as partiallyAnalyzedFiles[minified_no_source_map].
function minifiedBgNoMap() {
  const pad = ';a'.repeat(1100);
  return `chrome.tabs.query({});fetch('https://api.example.com/x');${pad}`;
}

test('regression coverage: partiallyAnalyzedFiles[minified_no_source_map] caps host-scope MEDIUM → LOW with rationale', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['<all_urls>'] }),
    'bg.js': minifiedBgNoMap(),
  });
  try {
    const { report, rules } = analyze(tmp);
    // Pre-condition: parser flagged the file as partial, non-resolved.
    const partial = report.partiallyAnalyzedFiles.find((p) => p.path === 'bg.js');
    assert.ok(partial, 'parser should flag bg.js as partially-analyzed');
    assert.notEqual(partial.reason, 'source_map_resolved');
    // The finding exists (broad declared + 1 observed host → MEDIUM
    // pre-cap; the cap pushes it down to LOW).
    const f = rules.hostScopeFindings.find((x) => x.kind === 'overbroad_host_permission');
    assert.ok(f, 'broad host_permissions + observable network signal → finding');
    assert.equal(f.confidence, 'LOW', 'partial-analysis cap should push MEDIUM → LOW');
    // Rationale string cites the specific file + reason and points at
    // the fix path.
    assert.match(
      f.explanation,
      /partially-analyzed/,
      'explanation should mention partial analysis',
    );
    assert.match(f.explanation, /bg\.js.*minified_no_source_map/, 'explanation should cite bg.js');
    assert.match(f.explanation, /source maps/, 'explanation should point at the fix path');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- regression coverage: executeScript target-host contribution ----------

test('regression coverage: executeScript threaded from chrome.tabs.query({url: LIT}, cb) contributes to observed scope', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      permissions: ['scripting'],
      host_permissions: ['<all_urls>'],
    }),
    'bg.js':
      "chrome.tabs.query({url: 'https://example.com/*'}, function(tabs){\n" +
      "  chrome.scripting.executeScript({target: {tabId: tabs[0].id}, files: ['content.js']});\n" +
      '});\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    // Parser attached the contributed pattern to the injection.
    assert.equal(report.executeScriptInjections.length, 1);
    assert.equal(
      report.executeScriptInjections[0].contributedHostPattern,
      'https://example.com/*',
      'parser should mark injection with contributedHostPattern',
    );
    // Host-scope finding still fires (<all_urls> is broader than
    // example.com) but observed scope shows the exec: contribution.
    const f = rules.hostScopeFindings.find((x) => x.kind === 'overbroad_host_permission');
    assert.ok(f, 'broad declared + 1 distinct exec-derived host → finding');
    assert.ok(
      f.observedPatterns.some((p) => p === 'exec:example.com'),
      `observedPatterns should include exec:example.com (got ${JSON.stringify(f.observedPatterns)})`,
    );
    assert.match(
      f.explanation,
      /executeScript-derived hosts/,
      'explanation should cite executeScript-derived hosts',
    );
    // A contribution caveat is also emitted (not a LOW non-detection).
    const contributionCaveat = rules.caveats.find((c) =>
      /threaded from surrounding chrome\.tabs\.query/.test(c.message),
    );
    assert.ok(contributionCaveat, 'regression case contribution caveat must be emitted');
    // The old "cannot statically infer" LOW caveat must NOT be emitted
    // for this site — contribution replaces caveat.
    const nonDetection = rules.caveats.find((c) =>
      /cannot statically infer the injection URL pattern/.test(c.message),
    );
    assert.equal(
      nonDetection,
      undefined,
      'contribution path must suppress the LOW non-detection caveat',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: executeScript threaded from chrome.tabs.query({url: LIT}).then(cb) also contributes', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      permissions: ['scripting'],
      host_permissions: ['<all_urls>'],
    }),
    'bg.js':
      "chrome.tabs.query({url: 'https://docs.example.com/*'}).then(function(tabs){\n" +
      "  chrome.scripting.executeScript({target: {tabId: tabs[0].id}, files: ['content.js']});\n" +
      '});\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    assert.equal(
      report.executeScriptInjections[0].contributedHostPattern,
      'https://docs.example.com/*',
    );
    const f = rules.hostScopeFindings.find((x) => x.kind === 'overbroad_host_permission');
    assert.ok(f);
    assert.ok(f.observedPatterns.includes('exec:docs.example.com'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: executeScript with literal numeric tabId → NO contribution, LOW caveat (no query to borrow from)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      permissions: ['scripting'],
      host_permissions: ['<all_urls>'],
    }),
    'bg.js': "chrome.scripting.executeScript({target: {tabId: 42}, files: ['content.js']});\n",
  });
  try {
    const { report, rules } = analyze(tmp);
    assert.equal(
      report.executeScriptInjections[0].contributedHostPattern,
      undefined,
      'literal tabId without threading → no contribution',
    );
    // LOW non-detection caveat fires.
    const nonDetection = rules.caveats.find((c) =>
      /cannot statically infer the injection URL pattern/.test(c.message),
    );
    assert.ok(nonDetection, 'non-threaded executeScript should fall back to LOW caveat');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: executeScript with variable-tabId in tabs.query where url is VARIABLE → NO contribution (non-literal query url)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      permissions: ['scripting'],
      host_permissions: ['<all_urls>'],
    }),
    'bg.js':
      'const pattern = globalThis.PATTERN;\n' +
      'chrome.tabs.query({url: pattern}, function(tabs){\n' +
      "  chrome.scripting.executeScript({target: {tabId: tabs[0].id}, files: ['content.js']});\n" +
      '});\n',
  });
  try {
    const { report, rules } = analyze(tmp);
    assert.equal(
      report.executeScriptInjections[0].contributedHostPattern,
      undefined,
      'non-literal query url → no contribution',
    );
    const nonDetection = rules.caveats.find((c) =>
      /cannot statically infer the injection URL pattern/.test(c.message),
    );
    assert.ok(nonDetection);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: cross-function flow is NOT traced (honest limitation)', () => {
  // The executeScript is inside a helper called from the tabs.query
  // callback — the analyzer does not trace the function boundary and
  // correctly returns no contribution for this shape.
  const tmp = makeExt({
    'manifest.json': baseManifest({
      permissions: ['scripting'],
      host_permissions: ['<all_urls>'],
    }),
    'bg.js':
      "function inject(tabId){ chrome.scripting.executeScript({target: {tabId}, files: ['content.js']}); }\n" +
      "chrome.tabs.query({url: 'https://example.com/*'}, function(tabs){ inject(tabs[0].id); });\n",
  });
  try {
    const { report } = analyze(tmp);
    assert.equal(
      report.executeScriptInjections[0].contributedHostPattern,
      undefined,
      'cross-function threading is honest non-detection',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('regression coverage: partially-analyzed with reason=source_map_resolved does NOT cap host-scope', () => {
  // Build a minified bg.js WITH a valid inline data: source-map. The parser
  // classifies this as source_map_resolved; no host-scope cap applies.
  const pad = ';a'.repeat(1100);
  const minified = `chrome.tabs.query({});fetch('https://api.example.com/x');${pad}`;
  const map = {
    version: 3,
    sources: ['bg.original.js'],
    names: [],
    mappings: 'AAAA',
    sourcesContent: ['chrome.tabs.query({});\n'],
  };
  const mapB64 = Buffer.from(JSON.stringify(map)).toString('base64');
  const mapComment = `\n//# sourceMappingURL=data:application/json;base64,${mapB64}`;
  const tmp = makeExt({
    'manifest.json': baseManifest({ host_permissions: ['<all_urls>'] }),
    'bg.js': minified + mapComment,
  });
  try {
    const { report, rules } = analyze(tmp);
    const partial = report.partiallyAnalyzedFiles.find((p) => p.path === 'bg.js');
    assert.ok(partial, 'parser should still flag bg.js as partially-analyzed');
    assert.equal(partial.reason, 'source_map_resolved');
    const f = rules.hostScopeFindings.find((x) => x.kind === 'overbroad_host_permission');
    assert.ok(f, 'finding still present');
    // Pre-cap tier is MEDIUM (1 distinct host, broad declared). The
    // source_map_resolved file MUST NOT trigger the cap — the remap
    // recovered full confidence.
    assert.equal(
      f.confidence,
      'MEDIUM',
      'source_map_resolved must NOT trigger the partial-analysis cap',
    );
    assert.doesNotMatch(
      f.explanation,
      /partially-analyzed/,
      'no partial-analysis rationale when map resolved',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
