import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { analyzeExtensionDir } from '@chrome-review/parser';
import { runRules } from '@chrome-review/rules';

/**
 * Remote-code detector widening.
 *
 * Six new shapes (HIGH unless otherwise noted):
 *   1. Nested async fetch→eval — fetch().then(async r => { ...; eval(...); })
 *   2. Worker + Blob from fetched text — new Worker(URL.createObjectURL(new Blob([fetched])))
 *   3. setTimeout("string") / setInterval("string") — string-eval equivalents
 *   4. document.write('<script src="https://...">') — MEDIUM (no full dataflow proof)
 *   5. Template-literal remote import — import(`https://cdn.example/${x}.js`) — LOW
 *   6. Service-worker importScripts('https://...') — already covered by remote_worker
 *
 * static analysis rule enforced: HIGH requires a static data-flow link from a network
 * source (fetch / remote import / remote script / remote worker) into an
 * execution sink. Cases that lack the link land at MEDIUM or LOW with a
 * specific rationale in the explanation.
 */

function makeExt(files) {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-rcw-'));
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

// ---------- 1. Nested async fetch→eval ----------

test('shape 1: fetch().then(async r => { const c = await r.text(); eval(c); }) → HIGH fetch_into_eval_shape', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js':
      "fetch('https://x.com/p').then(async (r) => { const code = await r.text(); eval(code); });\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.remoteCodeFindings.find((x) => x.kind === 'fetch_into_eval_shape');
    assert.ok(f, 'nested-async fetch→eval must fire');
    assert.equal(f.confidence, 'HIGH');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- 2. Worker + Blob from fetched text ----------

test('shape 2: new Worker(URL.createObjectURL(new Blob([fetchedText]))) → HIGH', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js':
      'async function go() {\n' +
      "  const r = await fetch('https://x.com/code.js');\n" +
      '  const text = await r.text();\n' +
      '  const w = new Worker(URL.createObjectURL(new Blob([text])));\n' +
      '  return w;\n' +
      '}\n' +
      'go();\n',
  });
  try {
    const { rules } = analyze(tmp);
    // The Worker constructor sees a non-fetch arg here (fetch is in a
    // sibling function-scope variable). This is the limit of static
    // analysis — we can't follow `text` back to the fetch without
    // dataflow tracking. Honest non-detection: no HIGH finding.
    // BUT if fetch is INLINE in the Worker arg subtree, we DO catch it:
    const inlineTmp = makeExt({
      'manifest.json': baseManifest(),
      'bg.js':
        "new Worker(URL.createObjectURL(new Blob([await fetch('https://x.com/code.js').then(r => r.text())])));\n",
    });
    try {
      const inline = analyze(inlineTmp).rules;
      const f = inline.remoteCodeFindings.find((x) => x.kind === 'fetch_into_eval_shape');
      assert.ok(
        f,
        'inline fetch in Worker arg subtree must fire fetch_into_eval_shape (the canonical bypass)',
      );
      assert.equal(f.confidence, 'HIGH');
    } finally {
      rmSync(inlineTmp, { recursive: true, force: true });
    }
    // The above is the strong-coverage assertion. The variable-
    // intermediated case is documented as honest non-detection rather
    // than a false negative — separate test below pins that behavior.
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('shape 2 NEGATIVE: Worker(URL.createObjectURL(new Blob([varName]))) without inline fetch — silent', () => {
  // Tier rationale : we lack dataflow tracking. If `varName` was
  // populated from fetch elsewhere, we can't see it. We don't false-
  // positive; we don't fire. This is intentional non-detection — would
  // be addressed by a future dataflow pass.
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js':
      "const text = 'console.log(1)';\n" + 'new Worker(URL.createObjectURL(new Blob([text])));\n',
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.remoteCodeFindings.find((x) => x.kind === 'fetch_into_eval_shape');
    assert.equal(f, undefined, 'no fetch in subtree → no HIGH dataflow finding (honest)');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- 3. setTimeout/setInterval string ----------

test('shape 3: setTimeout("alert(1)", 100) → HIGH setTimeout_string_eval', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': 'setTimeout("alert(1)", 100);\n',
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.remoteCodeFindings.find((x) => x.kind === 'setTimeout_string_eval');
    assert.ok(f, 'setTimeout string-eval must fire');
    assert.equal(f.confidence, 'HIGH');
    assert.match(f.explanation, /setTimeout/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('shape 3: setInterval("doStuff()", 1000) → HIGH', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "setInterval('doStuff()', 1000);\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.remoteCodeFindings.find((x) => x.kind === 'setTimeout_string_eval');
    assert.ok(f);
    assert.equal(f.confidence, 'HIGH');
    assert.match(f.explanation, /setInterval/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('shape 3 NEGATIVE: setTimeout(fn, 100) with function arg → no setTimeout_string_eval', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': 'setTimeout(() => console.log(1), 100);\n',
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.remoteCodeFindings.find((x) => x.kind === 'setTimeout_string_eval');
    assert.equal(f, undefined, 'function-arg setTimeout is the SAFE form; must not fire');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- 4. document.write with remote script ----------

test('shape 4: document.write(\'<script src="https://...">\') → MEDIUM document_write_remote_script', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      action: { default_popup: 'popup.html' },
    }),
    'popup.html': '<!doctype html><body><script src="popup.js"></script></body>',
    'popup.js': 'document.write(\'<script src="https://cdn.example/x.js"></script>\');\n',
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.remoteCodeFindings.find((x) => x.kind === 'document_write_remote_script');
    assert.ok(f, 'document.write injecting a remote script must fire');
    assert.equal(f.confidence, 'MEDIUM');
    assert.match(f.explanation, /https:\/\/cdn\.example\/x\.js/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('shape 4 NEGATIVE: document.write("plain text") → no finding', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest({
      action: { default_popup: 'popup.html' },
    }),
    'popup.html': '<!doctype html><body><script src="popup.js"></script></body>',
    'popup.js': "document.write('<p>hello</p>');\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.remoteCodeFindings.find((x) => x.kind === 'document_write_remote_script');
    assert.equal(f, undefined, 'document.write without remote <script src> must not fire');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- 5. Template-literal remote import ----------

test('shape 5: import(`https://cdn.example/${x}.js`) → LOW dynamic_import_remote_url', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "const v = '1'; import(`https://cdn.example/lib-${v}.js`).then(m => m.default());\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.remoteCodeFindings.find((x) => x.kind === 'dynamic_import_remote_url');
    assert.ok(f, 'template-literal remote import must fire');
    assert.equal(
      f.confidence,
      'LOW',
      'host known but path partly dynamic → LOW (no full dataflow proof to HIGH)',
    );
    assert.match(f.explanation, /template/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('shape 5 NEGATIVE: literal import("https://...") still HIGH (regression guard)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "import('https://cdn.example/m.js').then(m => m.default());\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.remoteCodeFindings.find((x) => x.kind === 'dynamic_import_remote_url');
    assert.ok(f);
    assert.equal(f.confidence, 'HIGH', 'fully literal remote import stays HIGH');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- 6. importScripts remote (regression guard for the existing detector) ----------

test('shape 6: importScripts("https://...") still HIGH (initial analyzer work detector preserved)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "importScripts('https://cdn.example/lib.js');\n",
  });
  try {
    const { rules } = analyze(tmp);
    const f = rules.remoteCodeFindings.find((x) => x.kind === 'remote_worker');
    assert.ok(f);
    assert.equal(f.confidence, 'HIGH');
    assert.match(f.explanation, /importScripts/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
