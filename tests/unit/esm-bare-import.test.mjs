import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { analyzeExtensionDir } from '@chrome-review/parser';

/**
 * regression coverage — ESM bare module specifier.
 *
 * before bare-import notes, ESM `import x from 'lodash'` was silently dropped (the
 * comment in ast-walker.ts even said so explicitly: "bare-module
 * imports are left silent; extensions rarely use them"). By contract we narrow the contract: bare specifiers are recorded as a
 * `bare_module_specifier_not_resolved` UnresolvedReference with a
 * message pointing the user at node_modules. We do NOT implement
 * node_modules resolution — that would be a significant feature.
 */

function makeExt(files) {
  const tmp = mkdtempSync(resolve(tmpdir(), 'cr-esm-bare-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = resolve(tmp, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  return tmp;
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

test('ESM `import x from "lodash"` → bare_module_specifier_not_resolved (bare-import regression)', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "import _ from 'lodash';\nconsole.log(_.chunk([1,2,3], 1));\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const unresolved = report.unresolved.find(
      (u) => u.reason === 'bare_module_specifier_not_resolved' && u.specifier === 'lodash',
    );
    assert.ok(unresolved, 'expected a bare_module_specifier_not_resolved record for lodash');
    assert.match(unresolved.message ?? '', /node_modules/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('ESM `import { x } from "@scope/pkg"` → bare_module_specifier_not_resolved', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "import { v } from '@chrome-review/types';\nconsole.log(v);\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const unresolved = report.unresolved.find(
      (u) =>
        u.reason === 'bare_module_specifier_not_resolved' && u.specifier === '@chrome-review/types',
    );
    assert.ok(unresolved, 'scoped bare ESM specifier should also be flagged');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('ESM `import "side-effect-only-pkg"` → bare_module_specifier_not_resolved', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "import 'side-effect-only-pkg';\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const unresolved = report.unresolved.find(
      (u) =>
        u.reason === 'bare_module_specifier_not_resolved' && u.specifier === 'side-effect-only-pkg',
    );
    assert.ok(unresolved, 'side-effect-only bare import must also be flagged');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('NEGATIVE: relative ESM import is NOT flagged as bare', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "import { x } from './helpers.js';\nconsole.log(x);\n",
    'helpers.js': 'export const x = 1;\n',
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const bare = report.unresolved.find((u) => u.reason === 'bare_module_specifier_not_resolved');
    assert.equal(bare, undefined, 'relative imports must not be tagged as bare module specifiers');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('NEGATIVE: remote ESM import → dynamic_import_remote_url, NOT bare', () => {
  const tmp = makeExt({
    'manifest.json': baseManifest(),
    'bg.js': "import x from 'https://cdn.example/m.js';\nconsole.log(x);\n",
  });
  try {
    const { report } = analyzeExtensionDir(tmp);
    const bare = report.unresolved.find((u) => u.reason === 'bare_module_specifier_not_resolved');
    assert.equal(bare, undefined, 'remote URL imports go through the remote-import path, not bare');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
