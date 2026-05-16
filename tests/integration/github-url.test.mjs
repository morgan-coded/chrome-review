import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fetchGitHubRepo, parseGitHubUrl } from '../../packages/cli/dist/github-url.js';

/**
 * side-panel support: opt-in integration tests that actually
 * hit github.com / codeload.github.com.
 *
 * These tests only run when `NETWORK_TESTS=1` is set in the environment
 * — CI does NOT set this variable, so CI runs never make outbound HTTP
 * to github.com. A human releasing the package runs
 * `NETWORK_TESTS=1 npm test` as part of the release runbook (see
 * docs/release.md), so pre-publish validation is explicit rather than
 * continuous.
 *
 * The target repo is `GoogleChrome/chrome-extensions-samples` — a
 * well-known, long-lived Apache-2.0 public repo that already backs
 * several corpus entries in this project. The subpath narrows the
 * download to a tiny sample so the tarball is small (few KB).
 */

const NETWORK = process.env.NETWORK_TESTS === '1';

test(
  'integration (NETWORK_TESTS=1): fetch + extract a real small public MV3 sample from github.com',
  { skip: !NETWORK },
  async () => {
    const url =
      'https://github.com/GoogleChrome/chrome-extensions-samples/tree/main/functional-samples/tutorial.reading-time';
    const parsed = parseGitHubUrl(url);
    assert.ok(parsed, 'integration fixture URL should parse');
    const res = await fetchGitHubRepo(parsed);
    try {
      assert.ok(
        existsSync(join(res.extensionRoot, 'manifest.json')),
        'tutorial.reading-time has a manifest.json at its subpath root',
      );
      assert.ok(res.tmpdir);
      assert.ok(res.ref);
    } finally {
      res.cleanup();
      assert.equal(existsSync(res.tmpdir), false, 'cleanup removed the tmpdir after success');
    }
  },
);

test(
  'integration (NETWORK_TESTS=1): not-found repo returns GitHubUrlError with actionable message',
  { skip: !NETWORK },
  async () => {
    const parsed = parseGitHubUrl(
      'https://github.com/this-owner-definitely-does-not-exist-19823/nor-does-this-repo-92834',
    );
    try {
      await fetchGitHubRepo(parsed);
      assert.fail('expected not_found');
    } catch (err) {
      assert.equal(err.kind, 'not_found');
      assert.match(err.message, /GITHUB_TOKEN/);
    }
  },
);
