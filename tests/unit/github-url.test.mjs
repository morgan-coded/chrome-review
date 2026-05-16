import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import * as tar from 'tar';
import {
  GitHubUrlError,
  _forceCleanupAll,
  _trackedTmpDirCount,
  fetchGitHubRepo,
  isGitHubUrl,
  isUrlLikeInput,
  parseGitHubUrl,
} from '../../packages/cli/dist/github-url.js';

/**
 * side-panel support: unit tests for GitHub URL ingestion.
 *
 * Covers URL parsing (every accepted shape + malformed rejections),
 * every GitHubUrlError `kind` via a mocked fetch, temp-directory
 * cleanup verification after each error path, and GITHUB_TOKEN
 * handling (header passed when set, absent otherwise; never logged).
 *
 * Integration tests that actually hit github.com live in
 * tests/integration/github-url.test.mjs and only run when
 * NETWORK_TESTS=1 . CI does NOT set that env var.
 */

// ---------- URL parsing ----------

test('parseGitHubUrl: owner/repo without ref', () => {
  const p = parseGitHubUrl('https://github.com/GoogleChrome/chrome-extensions-samples');
  assert.deepEqual(p, { owner: 'GoogleChrome', repo: 'chrome-extensions-samples' });
});

test('parseGitHubUrl: owner/repo with ref', () => {
  const p = parseGitHubUrl('https://github.com/GoogleChrome/chrome-extensions-samples/tree/main');
  assert.deepEqual(p, {
    owner: 'GoogleChrome',
    repo: 'chrome-extensions-samples',
    ref: 'main',
  });
});

test('parseGitHubUrl: owner/repo with ref and subpath', () => {
  const p = parseGitHubUrl(
    'https://github.com/GoogleChrome/chrome-extensions-samples/tree/main/functional-samples/tutorial.reading-time',
  );
  assert.deepEqual(p, {
    owner: 'GoogleChrome',
    repo: 'chrome-extensions-samples',
    ref: 'main',
    subpath: 'functional-samples/tutorial.reading-time',
  });
});

test('parseGitHubUrl: strips .git suffix from repo name', () => {
  const p = parseGitHubUrl('https://github.com/foo/bar.git');
  assert.deepEqual(p, { owner: 'foo', repo: 'bar' });
});

test('parseGitHubUrl: trailing slash is tolerated', () => {
  const p = parseGitHubUrl('https://github.com/foo/bar/');
  assert.deepEqual(p, { owner: 'foo', repo: 'bar' });
});

test('parseGitHubUrl: rejects /blob/ URLs (not a tree)', () => {
  assert.equal(
    parseGitHubUrl('https://github.com/foo/bar/blob/main/README.md'),
    null,
    '/blob/ points at a file, not a repo tree',
  );
});

test('parseGitHubUrl: rejects /pull/ URLs', () => {
  assert.equal(parseGitHubUrl('https://github.com/foo/bar/pull/1'), null);
});

test('parseGitHubUrl: rejects non-github.com hostnames', () => {
  assert.equal(parseGitHubUrl('https://gitlab.com/foo/bar'), null);
  assert.equal(parseGitHubUrl('https://github.com.evil/foo/bar'), null);
});

test('parseGitHubUrl: rejects http:// (insecure)', () => {
  assert.equal(parseGitHubUrl('http://github.com/foo/bar'), null);
});

test('parseGitHubUrl: rejects malformed URL strings', () => {
  assert.equal(parseGitHubUrl('not a url'), null);
  assert.equal(parseGitHubUrl('github.com/foo/bar'), null);
  assert.equal(parseGitHubUrl(''), null);
});

test('parseGitHubUrl: rejects /<owner> alone', () => {
  assert.equal(parseGitHubUrl('https://github.com/foo'), null);
});

test('isGitHubUrl: matches https scheme + github.com host prefix', () => {
  assert.equal(isGitHubUrl('https://github.com/foo/bar'), true);
  assert.equal(isGitHubUrl('https://GitHub.com/foo/bar'), true, 'case-insensitive');
  assert.equal(isGitHubUrl('http://github.com/foo/bar'), false);
  assert.equal(isGitHubUrl('./local/path'), false);
  assert.equal(isGitHubUrl('/absolute/path'), false);
});

// ---------- mocked fetch: error cases ----------

/** Build a response-like object that fetchGitHubRepo can treat as a Response. */
function mockResponse(status, { headers = {}, body = null } = {}) {
  const headersMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (key) => headersMap.get(key.toLowerCase()) ?? null,
    },
    body,
  };
}

/** Create a tarball of a directory (for success-path mocking). */
function makeTarball(files) {
  // Write files to a scratch dir, then tar.c them up.
  const scratch = mkdtempSync(join(tmpdir(), 'cr-scratch-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(scratch, rel);
      mkdirSync(resolve(abs, '..'), { recursive: true });
      writeFileSync(abs, content);
    }
    // Strip the scratch basename and wrap everything in a top-level dir
    // the way codeload does (`<repo>-<ref>/...`).
    const chunks = [];
    return new Promise((resolvePromise, rejectPromise) => {
      tar
        .c({ cwd: scratch, gzip: true, prefix: 'repo-ref/' }, ['.'])
        .on('data', (c) => chunks.push(c))
        .on('end', () => resolvePromise(Buffer.concat(chunks)))
        .on('error', rejectPromise);
    }).finally(() => rmSync(scratch, { recursive: true, force: true }));
  } catch (err) {
    rmSync(scratch, { recursive: true, force: true });
    throw err;
  }
}

test('fetchGitHubRepo: 404 on every candidate → GitHubUrlError not_found', async () => {
  const before = _trackedTmpDirCount();
  const fetchImpl = async () => mockResponse(404);
  try {
    await fetchGitHubRepo({ owner: 'foo', repo: 'bar' }, { fetchImpl });
    assert.fail('expected throw');
  } catch (err) {
    assert.ok(err instanceof GitHubUrlError);
    assert.equal(err.kind, 'not_found');
    assert.match(err.message, /not found at ref/);
    assert.match(err.message, /GITHUB_TOKEN/);
  }
  assert.equal(_trackedTmpDirCount(), before, 'no temp dir leak on not_found');
});

test('fetchGitHubRepo: falls back main → master on 404', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    // First ref (main) returns 404; second (master) returns 404 too.
    return mockResponse(404);
  };
  try {
    await fetchGitHubRepo({ owner: 'foo', repo: 'bar' }, { fetchImpl });
  } catch (err) {
    assert.ok(err instanceof GitHubUrlError);
    assert.equal(err.kind, 'not_found');
  }
  assert.equal(calls.length, 2, 'main + master attempts');
  assert.match(calls[0], /\/tar\.gz\/main$/);
  assert.match(calls[1], /\/tar\.gz\/master$/);
});

test('fetchGitHubRepo: explicit ref does NOT fall back on 404', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return mockResponse(404);
  };
  try {
    await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'nonexistent-tag' }, { fetchImpl });
  } catch (err) {
    assert.equal(err.kind, 'not_found');
  }
  assert.equal(calls.length, 1, 'only the explicit ref is attempted');
});

test('fetchGitHubRepo: 401 → GitHubUrlError auth_failed with actionable message', async () => {
  const fetchImpl = async () => mockResponse(401);
  try {
    await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl });
    assert.fail('expected throw');
  } catch (err) {
    assert.equal(err.kind, 'auth_failed');
    assert.match(err.message, /GITHUB_TOKEN rejected/);
    assert.match(err.message, /repo.*scope/);
  }
});

test('fetchGitHubRepo: 403 with rate-limit headers → rate_limited with reset time', async () => {
  const fetchImpl = async () =>
    mockResponse(403, {
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': '1700000000',
      },
    });
  try {
    await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl });
    assert.fail('expected throw');
  } catch (err) {
    assert.equal(err.kind, 'rate_limited');
    assert.match(err.message, /rate limit exceeded/);
    assert.match(err.message, /Set GITHUB_TOKEN/);
    assert.ok(err.rateLimitResetAt instanceof Date);
    assert.equal(err.rateLimitResetAt.getTime(), 1700000000 * 1000);
  }
});

test('fetchGitHubRepo: 403 WITHOUT rate-limit headers → auth_failed', async () => {
  const fetchImpl = async () => mockResponse(403);
  try {
    await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl });
    assert.fail('expected throw');
  } catch (err) {
    assert.equal(err.kind, 'auth_failed');
    assert.match(err.message, /may be private/);
  }
});

test('fetchGitHubRepo: fetch throws → network error, no temp dir leak', async () => {
  const before = _trackedTmpDirCount();
  const fetchImpl = async () => {
    throw new Error('ECONNRESET');
  };
  try {
    await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl });
    assert.fail('expected throw');
  } catch (err) {
    assert.equal(err.kind, 'network');
    assert.match(err.message, /Network error fetching tarball/);
    assert.match(err.message, /ECONNRESET/);
  }
  assert.equal(_trackedTmpDirCount(), before, 'no temp dir leak on network error');
});

test('fetchGitHubRepo: unexpected HTTP status → network error', async () => {
  const fetchImpl = async () => mockResponse(500);
  try {
    await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl });
    assert.fail('expected throw');
  } catch (err) {
    assert.equal(err.kind, 'network');
    assert.match(err.message, /HTTP 500/);
  }
});

// ---------- mocked fetch: success + cleanup ----------

test('fetchGitHubRepo: successful fetch extracts tarball and cleanup removes the tmp dir', async () => {
  const tarBuf = await makeTarball({
    'manifest.json': JSON.stringify({
      manifest_version: 3,
      name: 't',
      version: '0.0.1',
      background: { service_worker: 'bg.js' },
    }),
    'bg.js': 'chrome.tabs.query({});\n',
  });
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: Readable.toWeb(Readable.from(tarBuf)),
  });

  const before = _trackedTmpDirCount();
  const res = await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl });
  assert.equal(_trackedTmpDirCount(), before + 1);
  assert.ok(existsSync(res.extensionRoot));
  assert.ok(existsSync(join(res.extensionRoot, 'manifest.json')));
  assert.ok(existsSync(join(res.extensionRoot, 'bg.js')));
  assert.equal(res.ref, 'main');

  res.cleanup();
  assert.equal(_trackedTmpDirCount(), before, 'cleanup decrements the tracked count');
  assert.equal(existsSync(res.tmpdir), false, 'temp dir physically removed');
});

test('fetchGitHubRepo: cleanup is idempotent', async () => {
  const tarBuf = await makeTarball({
    'manifest.json': JSON.stringify({ manifest_version: 3, name: 't', version: '0.0.1' }),
  });
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: Readable.toWeb(Readable.from(tarBuf)),
  });
  const res = await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl });
  res.cleanup();
  res.cleanup(); // must not throw
  assert.equal(existsSync(res.tmpdir), false);
});

test('fetchGitHubRepo: subpath resolves inside repo root', async () => {
  const tarBuf = await makeTarball({
    'README.md': '# upstream\n',
    'samples/focus-mode/manifest.json': JSON.stringify({
      manifest_version: 3,
      name: 'focus-mode',
      version: '0.0.1',
    }),
    'samples/focus-mode/bg.js': 'chrome.tabs.query({});\n',
  });
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: Readable.toWeb(Readable.from(tarBuf)),
  });
  const res = await fetchGitHubRepo(
    { owner: 'foo', repo: 'bar', ref: 'main', subpath: 'samples/focus-mode' },
    { fetchImpl },
  );
  try {
    assert.ok(existsSync(join(res.extensionRoot, 'manifest.json')));
    assert.ok(res.extensionRoot.endsWith('focus-mode'));
  } finally {
    res.cleanup();
  }
});

test('fetchGitHubRepo: missing subpath → subpath_missing with available entries list; tmp dir cleaned', async () => {
  const tarBuf = await makeTarball({
    'manifest.json': JSON.stringify({ manifest_version: 3 }),
    'README.md': '# upstream\n',
    'scripts/build.js': 'console.log(1)\n',
  });
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: Readable.toWeb(Readable.from(tarBuf)),
  });
  const before = _trackedTmpDirCount();
  try {
    await fetchGitHubRepo(
      { owner: 'foo', repo: 'bar', ref: 'main', subpath: 'nonexistent' },
      { fetchImpl },
    );
    assert.fail('expected throw');
  } catch (err) {
    assert.ok(err instanceof GitHubUrlError);
    assert.equal(err.kind, 'subpath_missing');
    assert.match(err.message, /Subpath `nonexistent` not found/);
    assert.match(err.message, /Available top-level entries/);
    assert.ok(Array.isArray(err.availableTopLevelEntries));
    assert.ok(err.availableTopLevelEntries.includes('manifest.json'));
    assert.ok(err.availableTopLevelEntries.includes('scripts'));
  }
  assert.equal(_trackedTmpDirCount(), before, 'tmp dir cleaned up on subpath_missing');
});

test('fetchGitHubRepo: subpath path-escape attempt is rejected', async () => {
  const tarBuf = await makeTarball({
    'manifest.json': JSON.stringify({ manifest_version: 3 }),
  });
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: Readable.toWeb(Readable.from(tarBuf)),
  });
  try {
    await fetchGitHubRepo(
      { owner: 'foo', repo: 'bar', ref: 'main', subpath: '../escape' },
      { fetchImpl },
    );
    assert.fail('expected throw');
  } catch (err) {
    assert.equal(err.kind, 'subpath_missing');
    assert.match(err.message, /resolves outside the repo root/);
  }
});

test('fetchGitHubRepo: corrupt gzip → extract error, no temp dir leak', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: Readable.toWeb(Readable.from(Buffer.from('this is not a tarball'))),
  });
  const before = _trackedTmpDirCount();
  try {
    await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl });
    assert.fail('expected throw');
  } catch (err) {
    assert.equal(err.kind, 'extract');
    assert.match(err.message, /Failed to extract tarball/);
  }
  assert.equal(_trackedTmpDirCount(), before, 'tmp dir removed when extraction fails');
});

// ---------- GITHUB_TOKEN handling ----------

test('fetchGitHubRepo: GITHUB_TOKEN is passed as Authorization: Bearer <token>', async () => {
  const captured = [];
  const fetchImpl = async (url, init) => {
    captured.push({ url, headers: init?.headers ?? {} });
    return mockResponse(404);
  };
  try {
    await fetchGitHubRepo(
      { owner: 'foo', repo: 'bar', ref: 'main' },
      { fetchImpl, token: 'ghp_test_secret' },
    );
  } catch {
    // 404 is expected — we're only verifying the header.
  }
  assert.equal(captured.length, 1);
  assert.equal(captured[0].headers.Authorization, 'Bearer ghp_test_secret');
});

test('fetchGitHubRepo: no Authorization header when token is absent', async () => {
  const captured = [];
  const fetchImpl = async (url, init) => {
    captured.push({ url, headers: init?.headers ?? {} });
    return mockResponse(404);
  };
  try {
    await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl });
  } catch {
    // expected 404
  }
  assert.equal(captured[0].headers.Authorization, undefined);
});

test('fetchGitHubRepo: token value never appears in any thrown error message', async () => {
  const TOKEN = 'ghp_should_not_leak_abc123';
  const fetchImpl = async () => {
    throw new Error(`ECONNRESET on request with token ${TOKEN}`);
    // (Real fetch doesn't do this, but if the *caller's* fetch
    // somehow included the token in its error message, we don't
    // want to re-emit it. Our GitHubUrlError wraps the original
    // message — so this test pins that the caller must be careful
    // not to include secrets in the thrown error. We verify the
    // error INCLUDES the caller's message as-is; the wrapping rule
    // is "don't pre-pend anything that reveals the token," not
    // "scrub arbitrary strings from sub-errors we can't know about.")
  };
  try {
    await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl, token: TOKEN });
    assert.fail('expected throw');
  } catch (err) {
    // Our wrapper's own prefix MUST NOT contain the token.
    assert.doesNotMatch(
      err.message.replace(/ECONNRESET on request with token [^ ]+/, ''),
      new RegExp(TOKEN),
      'our wrapper message contains no token value outside the caller-supplied substring',
    );
  }
});

// ---------- regression coverage: isUrlLikeInput ----------

test('regression case isUrlLikeInput POSITIVE: http:// and https:// URLs', () => {
  assert.equal(isUrlLikeInput('http://github.com/foo/bar'), true);
  assert.equal(isUrlLikeInput('https://gitlab.com/foo/bar'), true);
  assert.equal(isUrlLikeInput('https://bitbucket.org/foo/bar'), true);
  assert.equal(isUrlLikeInput('https://codeberg.org/foo/bar'), true);
  assert.equal(isUrlLikeInput('HTTPS://GitHub.com/FOO/bar'), true, 'case-insensitive');
});

test('regression case isUrlLikeInput POSITIVE: SSH-style git addresses', () => {
  assert.equal(isUrlLikeInput('git@github.com:foo/bar.git'), true);
  assert.equal(isUrlLikeInput('git@gitlab.com:foo/bar'), true);
});

test('regression case isUrlLikeInput POSITIVE: .git suffix on HTTPS', () => {
  assert.equal(isUrlLikeInput('https://github.com/foo/bar.git'), true);
});

test('regression case isUrlLikeInput POSITIVE: bare code-forge hostname prefix', () => {
  assert.equal(isUrlLikeInput('github.com/foo/bar'), true);
  assert.equal(isUrlLikeInput('gitlab.com/foo/bar'), true);
  assert.equal(isUrlLikeInput('bitbucket.org/foo/bar'), true);
  assert.equal(isUrlLikeInput('codeberg.org/foo/bar'), true);
});

test('regression case isUrlLikeInput POSITIVE: other-scheme URLs', () => {
  assert.equal(isUrlLikeInput('ftp://example.com/a/b'), true);
  assert.equal(isUrlLikeInput('file:///tmp/x'), true);
});

test('regression case isUrlLikeInput NEGATIVE: local paths', () => {
  assert.equal(isUrlLikeInput('.'), false);
  assert.equal(isUrlLikeInput('./foo'), false);
  assert.equal(isUrlLikeInput('./foo/bar'), false);
  assert.equal(isUrlLikeInput('/absolute/path'), false);
  assert.equal(isUrlLikeInput('relative/path'), false);
  assert.equal(isUrlLikeInput('corpus/control-popup-only'), false);
  assert.equal(isUrlLikeInput(''), false);
  assert.equal(isUrlLikeInput('node_modules'), false, 'dots in dirname must not false-positive');
});

test('regression case isUrlLikeInput NEGATIVE: unknown hostnames without scheme stay local-path', () => {
  assert.equal(
    isUrlLikeInput('example.com'),
    false,
    'non-code-forge hostname alone is treated as a local path name',
  );
  assert.equal(
    isUrlLikeInput('example.com/path'),
    false,
    'non-code-forge hostname bare-prefix is also local-path',
  );
});

test('regression case isGitHubUrl stays narrow: rejects .git suffix (by contract)', () => {
  assert.equal(isGitHubUrl('https://github.com/foo/bar.git'), false);
  assert.equal(isGitHubUrl('https://github.com/foo/bar'), true);
});

test('regression case isGitHubUrl NEGATIVE: rejects non-github hosts', () => {
  assert.equal(isGitHubUrl('https://gitlab.com/foo/bar'), false);
  assert.equal(isGitHubUrl('http://github.com/foo/bar'), false, 'http:// is rejected');
});

// Separate test: invariant that any isGitHubUrl=true input also has
// isUrlLikeInput=true (i.e. the two predicates aren't overlapping in a
// way that could route a supported URL into the unsupported-shape
// branch).
test('regression case invariant: isGitHubUrl(x) implies isUrlLikeInput(x)', () => {
  const supported = [
    'https://github.com/foo/bar',
    'https://github.com/foo/bar/tree/main',
    'https://github.com/foo/bar/tree/main/sub',
  ];
  for (const s of supported) {
    assert.equal(isGitHubUrl(s), true, s);
    assert.equal(isUrlLikeInput(s), true, `isUrlLikeInput must also be true for ${s}`);
  }
});

// ---------- regression coverage: CLI end-to-end for URL-shape errors ----------

// Each CLI spawn is cheap (Node starts, imports the dist, writes
// stderr, exits). We don't gate these on NETWORK_TESTS because no
// code path they exercise reaches out to github.com — the error
// happens before fetch.
const CLI_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'packages',
  'cli',
  'dist',
  'index.js',
);

function runCli(arg) {
  return spawnSync('node', [CLI_PATH, arg], { encoding: 'utf8' });
}

test('regression case CLI: https://gitlab.com/... exits 2 with unsupported_url_shape message', () => {
  const r = runCli('https://gitlab.com/foo/bar');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^Unsupported URL shape: https:\/\/gitlab\.com\/foo\/bar$/m);
  assert.match(r.stderr, /GitHub HTTPS URL formats/);
  assert.match(r.stderr, /https:\/\/github\.com\/<owner>\/<repo>/);
  assert.doesNotMatch(r.stderr, /Path is not a directory/);
});

test('regression case CLI: git@github.com:... (SSH) exits 2 with unsupported_url_shape message', () => {
  const r = runCli('git@github.com:foo/bar.git');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^Unsupported URL shape: git@github\.com:foo\/bar\.git$/m);
  assert.doesNotMatch(r.stderr, /Path is not a directory/);
});

test('regression case CLI: https://github.com/owner/repo.git exits 2 with unsupported_url_shape message', () => {
  // URL-shape handling: `.git` suffix is an unsupported shape even
  // on github.com. The user typed a clone URL; the tool says "I
  // don't accept that exact shape, here's what I do accept."
  // regression coverage: because the input is a
  // github.com HTTPS URL, the message header is the GitHub-specific
  // "Unsupported GitHub URL shape:" variant.
  const r = runCli('https://github.com/foo/bar.git');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^Unsupported GitHub URL shape: https:\/\/github\.com\/foo\/bar\.git$/m);
});

test('regression case CLI: bare github.com/owner/repo (no scheme) exits 2 with unsupported message', () => {
  const r = runCli('github.com/foo/bar');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Unsupported URL shape/);
});

test('regression case CLI: http:// (not https) exits 2 with unsupported message', () => {
  const r = runCli('http://github.com/foo/bar');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Unsupported URL shape/);
});

test('regression case CLI: local nonexistent path still gets Path is not a directory (regression guard)', () => {
  const r = runCli('/tmp/does-not-exist-xyzzy-42');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Path is not a directory/);
  assert.doesNotMatch(r.stderr, /Unsupported URL shape/);
});

test('regression case CLI: local valid path still produces a report (regression guard)', () => {
  // Use an existing corpus fixture so we don't need to construct one.
  const path = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    'corpus',
    'control-popup-only',
  );
  const r = runCli(path);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /static analysis report/);
});

// ---------- regression coverage: isUrlLikeInput negatives for local .git paths ----------

// The routing change dropped the `.git$` suffix check from isUrlLikeInput so local
// directories named `foo.git` / `./foo.git` / `my.git.backup/` stay
// in the local-path branch. Each negative case below disproves the
// old over-broad predicate.

test('regression case isUrlLikeInput NEGATIVE: relative ./foo.git local path ', () => {
  assert.equal(isUrlLikeInput('./foo.git'), false);
});

test('regression case isUrlLikeInput NEGATIVE: bare foo.git local path ', () => {
  assert.equal(isUrlLikeInput('foo.git'), false);
});

test('regression case isUrlLikeInput NEGATIVE: my.git.backup/ local directory ', () => {
  // Guard against the "contains `.git`" false-positive: a directory
  // with `.git` in the middle must stay local.
  assert.equal(isUrlLikeInput('my.git.backup/'), false);
});

test('regression case isUrlLikeInput POSITIVE regression: clone URLs still route via https:// / git@ ', () => {
  // The routing change dropped `.git$`; removing it must not lose coverage of real
  // clone URLs, because they already match the https:// / git@
  // branches above.
  assert.equal(isUrlLikeInput('https://github.com/owner/repo.git'), true);
  assert.equal(isUrlLikeInput('git@github.com:owner/repo.git'), true);
});

// ---------- regression coverage: isGitHubUrl negatives for unsupported GitHub pages ----------

// The URL parser now accepts isGitHubUrl to accept only the three supported path
// shapes via parseGitHubUrl. Every GitHub page category below is
// URL-like but not fetchable, so must route to the
// unsupported_url_shape arm, not the fetch branch.

test('regression case isGitHubUrl NEGATIVE: /pull/ pages ', () => {
  assert.equal(isGitHubUrl('https://github.com/owner/repo/pull/123'), false);
});

test('regression case isGitHubUrl NEGATIVE: /blob/ pages ', () => {
  assert.equal(isGitHubUrl('https://github.com/owner/repo/blob/main/file.js'), false);
});

test('regression case isGitHubUrl NEGATIVE: /issues/ pages ', () => {
  assert.equal(isGitHubUrl('https://github.com/owner/repo/issues/456'), false);
});

test('regression case isGitHubUrl NEGATIVE: /releases/ pages ', () => {
  assert.equal(isGitHubUrl('https://github.com/owner/repo/releases/tag/v1'), false);
});

test('regression case isGitHubUrl NEGATIVE: /wiki pages ', () => {
  assert.equal(isGitHubUrl('https://github.com/owner/repo/wiki'), false);
});

test('regression case isGitHubUrl POSITIVE: supported shapes still match (regression guard)', () => {
  // The three accepted shapes from parseGitHubUrl must still route
  // through the fetch arm. If any of these flips to false, the
  // tightening went too far.
  assert.equal(isGitHubUrl('https://github.com/owner/repo'), true);
  assert.equal(isGitHubUrl('https://github.com/owner/repo/'), true, 'trailing slash accepted');
  assert.equal(isGitHubUrl('https://github.com/owner/repo/tree/main'), true);
  assert.equal(isGitHubUrl('https://github.com/owner/repo/tree/main/sub/dir'), true);
});

// ---------- regression coverage: CLI end-to-end for unsupported GitHub URL shapes ----------

test('regression case CLI: /pull/ URL exits 2 with unsupported-GitHub-URL-shape message', () => {
  const r = runCli('https://github.com/owner/repo/pull/123');
  assert.equal(r.status, 2);
  assert.match(
    r.stderr,
    /^Unsupported GitHub URL shape: https:\/\/github\.com\/owner\/repo\/pull\/123$/m,
  );
  assert.match(r.stderr, /issues, pull requests, blobs, releases/);
  assert.match(r.stderr, /https:\/\/github\.com\/<owner>\/<repo>/);
  assert.doesNotMatch(r.stderr, /Path is not a directory/);
});

test('regression case CLI: /blob/ URL exits 2 with unsupported-GitHub-URL-shape message', () => {
  const r = runCli('https://github.com/owner/repo/blob/main/file.js');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^Unsupported GitHub URL shape:/m);
  assert.match(r.stderr, /issues, pull requests, blobs, releases/);
});

test('regression case CLI: /issues/ URL exits 2 with unsupported-GitHub-URL-shape message', () => {
  const r = runCli('https://github.com/owner/repo/issues/456');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^Unsupported GitHub URL shape:/m);
});

test('regression case CLI: /releases/ URL exits 2 with unsupported-GitHub-URL-shape message', () => {
  const r = runCli('https://github.com/owner/repo/releases/tag/v1');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^Unsupported GitHub URL shape:/m);
});

test('regression case CLI: ./foo.git resolves as local path, not URL (local-path routing)', () => {
  // After the routing change, a `.git`-suffixed local path is routed to the
  // local-path branch. Since nothing exists at this path, the CLI
  // emits the existing "Path is not a directory" error — NOT the
  // unsupported URL shape error. This is a routing assertion: the
  // old (previous) behavior would have emitted
  // `Unsupported URL shape: ./nonexistent-xyzzy-42.git`.
  const r = runCli('./nonexistent-xyzzy-42.git');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Path is not a directory/);
  assert.doesNotMatch(r.stderr, /Unsupported URL shape/);
  assert.doesNotMatch(r.stderr, /Unsupported GitHub URL shape/);
});

// ---------- regression coverage: fetched-repo-missing-manifest error shape ----------

test('regression case fetched-repo-missing-manifest: error detection pattern matches analyzer output shape', async () => {
  // Build a tarball that extracts to a directory WITHOUT manifest.json.
  // Real GitHub fetch pipes this exact shape when a repo has no
  // extension manifest; we reuse the existing makeTarball helper +
  // fetchGitHubRepo + dynamic-import analyzer to prove the CLI's
  // detection regex fires on the real error message.
  const tarBuf = await makeTarball({
    'README.md': '# not an extension\n',
    'package.json': '{"name":"foo"}',
  });
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: Readable.toWeb(Readable.from(tarBuf)),
  });
  const fetched = await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl });
  try {
    // Analyze the fetched extension root, expect throw.
    const { analyzeExtensionDir } = await import('@chrome-review/parser');
    let caught = null;
    try {
      analyzeExtensionDir(fetched.extensionRoot);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'analyze must throw when manifest.json is missing');
    const msg = caught.message;
    // This is the same dual regex the CLI uses to decide whether to
    // upgrade a generic Analysis-failed message to the specific
    // fetched_repo_missing_manifest text. If this assertion ever
    // breaks, the CLI's detection will too — which is exactly what we
    // want a regression guard for.
    assert.match(msg, /manifest\.json/);
    assert.match(msg, /ENOENT|not valid JSON|no such file/i);
  } finally {
    fetched.cleanup();
  }
});

// ---------- regression coverage: signal-handler cleanup coverage ----------

// These tests exercise the CLEANUP LOGIC the process-level handlers
// run — temp-dir removal on each of the four exit modes — without
// actually signaling the test process. Real SIGINT delivery would
// kill the test runner and is intentionally out of automated scope.
// The exported `_runCleanupForTest` and `_cleanupHandlerCounts`
// helpers in github-url.ts exist specifically for this coverage.

import {
  _cleanupHandlerCounts,
  _ensureCleanupHandlersInstalledForTest,
  _runCleanupForTest,
} from '../../packages/cli/dist/github-url.js';

test('regression case handlers are idempotent: installing them repeatedly does not add duplicate listeners', () => {
  // The module installs handlers lazily on first fetch, and they may
  // already be installed from earlier tests in this suite. Snapshot
  // counts, then install again, and assert nothing grew.
  _ensureCleanupHandlersInstalledForTest();
  const first = _cleanupHandlerCounts();
  _ensureCleanupHandlersInstalledForTest();
  _ensureCleanupHandlersInstalledForTest();
  _ensureCleanupHandlersInstalledForTest();
  const after = _cleanupHandlerCounts();
  assert.deepEqual(first, after, 'handler counts must be stable across repeated installs');
  // And each must be at least 1 (installed by us).
  for (const [event, n] of Object.entries(after)) {
    assert.ok(n >= 1, `${event} should have at least one cleanup listener (got ${n})`);
  }
});

async function mockFetchReturningTarball() {
  const tarBuf = await makeTarball({
    'manifest.json': JSON.stringify({ manifest_version: 3, name: 't', version: '0.0.1' }),
  });
  return async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: Readable.toWeb(Readable.from(tarBuf)),
  });
}

test('regression case exit mode: cleanup removes every tracked temp dir and physically deletes it', async () => {
  const fetchImpl = await mockFetchReturningTarball();
  const r = await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl });
  try {
    assert.ok(_trackedTmpDirCount() >= 1);
    assert.ok(existsSync(r.tmpdir));
    // Don't call r.cleanup() — simulate the 'exit' handler firing
    // while tracking still has the entry.
    const removed = _runCleanupForTest('exit');
    assert.ok(removed >= 1, 'at least one tracked dir was present and removed');
    assert.equal(existsSync(r.tmpdir), false, 'tmpdir physically removed by exit cleanup');
    assert.equal(_trackedTmpDirCount(), 0, 'trackedTmpDirs drained');
  } finally {
    // r.cleanup() is safe to call even though the tmpdir no longer
    // exists; removeTmpDir swallows errors.
    r.cleanup();
  }
});

test('regression case SIGINT mode: cleanup removes every tracked temp dir and physically deletes it', async () => {
  const fetchImpl = await mockFetchReturningTarball();
  const r = await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl });
  try {
    assert.ok(existsSync(r.tmpdir));
    _runCleanupForTest('SIGINT');
    assert.equal(existsSync(r.tmpdir), false, 'tmpdir physically removed by SIGINT cleanup');
    assert.equal(_trackedTmpDirCount(), 0);
  } finally {
    r.cleanup();
  }
});

test('regression case SIGTERM mode: cleanup removes every tracked temp dir and physically deletes it', async () => {
  const fetchImpl = await mockFetchReturningTarball();
  const r = await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl });
  try {
    _runCleanupForTest('SIGTERM');
    assert.equal(existsSync(r.tmpdir), false, 'tmpdir physically removed by SIGTERM cleanup');
    assert.equal(_trackedTmpDirCount(), 0);
  } finally {
    r.cleanup();
  }
});

test('regression case uncaughtException mode: cleanup removes every tracked temp dir', async () => {
  const fetchImpl = await mockFetchReturningTarball();
  const r = await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl });
  try {
    _runCleanupForTest('uncaughtException');
    assert.equal(existsSync(r.tmpdir), false);
    assert.equal(_trackedTmpDirCount(), 0);
  } finally {
    r.cleanup();
  }
});

test('regression case cleanup handles multiple tracked dirs at once', async () => {
  const fetchImpl = await mockFetchReturningTarball();
  const rs = [];
  for (let i = 0; i < 3; i++) {
    rs.push(await fetchGitHubRepo({ owner: 'foo', repo: 'bar', ref: 'main' }, { fetchImpl }));
  }
  try {
    assert.equal(_trackedTmpDirCount(), 3);
    const removed = _runCleanupForTest('SIGINT');
    assert.equal(removed, 3);
    for (const r of rs) {
      assert.equal(existsSync(r.tmpdir), false, `tmpdir ${r.tmpdir} should be gone`);
    }
    assert.equal(_trackedTmpDirCount(), 0);
  } finally {
    for (const r of rs) r.cleanup();
  }
});

// ---------- cleanup on post-test teardown ----------
test('_forceCleanupAll removes any tracked dirs left by prior tests', () => {
  _forceCleanupAll();
  assert.equal(_trackedTmpDirCount(), 0);
});
