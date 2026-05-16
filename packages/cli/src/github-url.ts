import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';

/**
 * GitHub URL ingestion for the CLI.
 *
 * The analyzer runs against a local unpacked Chrome extension
 * directory, which for remote inputs means fetching the repo as a
 * tarball, extracting it to a unique temp directory, and handing the
 * extracted path to the existing local-path analyzer code. No git
 * shell dependency, no OAuth flow, no private-repo auth surface
 * beyond a `GITHUB_TOKEN` env var. Temp-directory lifecycle is
 * explicit: every temp dir this module creates is tracked and
 * removed on normal return, on every typed error path, and on the
 * four process-level exit modes ('exit', 'SIGINT', 'SIGTERM',
 * 'uncaughtException') via handlers installed lazily on first fetch.
 * The cleanup LOGIC is unit-tested via the `_runCleanupForTest` /
 * `_cleanupHandlerCounts` test-only exports. Actual OS signal delivery is not
 * exercised by automated tests because real SIGINT would kill the
 * test runner; the logic behind the handler is what the tests pin.
 *
 * Error surfaces (each maps to a specific CLI exit-code + message in
 * index.ts):
 *   - invalid URL format          → `GitHubUrlError` with kind='invalid_url'
 *   - repository not found (404)  → kind='not_found'
 *   - auth rejected (401)          → kind='auth_failed'
 *   - rate limit exceeded (403)    → kind='rate_limited' (with reset header when provided)
 *   - network / fetch failure     → kind='network'
 *   - tarball extraction failed   → kind='extract'
 *   - subpath missing from repo   → kind='subpath_missing'
 */

/** Shape of a statically-parseable GitHub tree URL. */
export interface ParsedGitHubUrl {
  owner: string;
  repo: string;
  /** When absent, fetchGitHubRepo tries `main` then falls back to `master`. */
  ref?: string;
  /** Extension-root subpath inside the repo, if the URL targets a subtree. */
  subpath?: string;
}

export type GitHubUrlErrorKind =
  | 'invalid_url'
  | 'unsupported_url_shape'
  | 'not_found'
  | 'auth_failed'
  | 'rate_limited'
  | 'network'
  | 'extract'
  | 'subpath_missing'
  | 'fetched_repo_missing_manifest';

export class GitHubUrlError extends Error {
  kind: GitHubUrlErrorKind;
  /** When kind='rate_limited' and the response carried a reset timestamp. */
  rateLimitResetAt?: Date;
  /** When kind='subpath_missing' — a listing of the repo root to help the user correct the URL. */
  availableTopLevelEntries?: string[];
  constructor(kind: GitHubUrlErrorKind, message: string, extra?: Partial<GitHubUrlError>) {
    super(message);
    this.name = 'GitHubUrlError';
    this.kind = kind;
    if (extra?.rateLimitResetAt) this.rateLimitResetAt = extra.rateLimitResetAt;
    if (extra?.availableTopLevelEntries)
      this.availableTopLevelEntries = extra.availableTopLevelEntries;
  }
}

/**
 * Does this input name a GitHub repo in one of the three supported
 * shapes? The implementation delegates
 * shape validation to `parseGitHubUrl` (which enforces
 * `/<owner>/<repo>` / `/<owner>/<repo>/tree/<ref>` /
 * `/<owner>/<repo>/tree/<ref>/<subpath>` and rejects everything
 * else). A `.git` suffix on the repo name is rejected up-front per
 * the supported URL-shape behavior; those inputs are caught
 * by `isUrlLikeInput` below and surface as `unsupported_url_shape`
 * instead of being silently rewritten to drop the `.git`.
 *
 * Returns false for unsupported GitHub pages such as `/pull/`,
 * `/blob/`, `/issues/`, `/releases/`, `/wiki/`, etc. — those are
 * URL-like (caught by `isUrlLikeInput`) but not fetchable as repos.
 */
export function isGitHubUrl(s: string): boolean {
  if (/\.git$/i.test(s)) return false;
  return parseGitHubUrl(s) !== null;
}

/**
 * regression coverage: does this input LOOK like the
 * user was trying to name a repo — even though we can't (or won't)
 * fetch it? The CLI uses this to distinguish "definitely a local
 * path" from "URL-shaped but unsupported" so the latter produces a
 * specific actionable error instead of falling through to
 * `Path is not a directory`.
 *
 * Positive for:
 *   - any `http://` or `https://` URL (only github.com https with
 *     one of the three supported shapes is actually fetched; every
 *     other hostname / scheme / path structure is caught here).
 *   - SSH-style `git@host:owner/repo` addresses.
 *   - bare hostname prefixes like `github.com/foo/bar`,
 *     `gitlab.com/foo`, `bitbucket.org/foo`, `codeberg.org/foo`.
 *   - anything containing `://` (other schemes like `ftp://`).
 *
 * Negative for local paths, including paths ending in `.git`: `.`,
 * `./foo`, `./foo.git`, `/abs/path`, `relative/path`, bare filenames,
 * `my.git.backup/`, and the empty string. Local directories named
 * `foo.git` or `my.git.backup/` are valid local paths, and a clone
 * URL like `https://github.com/foo/bar.git` is already caught by the
 * `https://` check above.
 *
 * `isGitHubUrl` is strictly narrower — it matches only the three
 * supported HTTPS shapes — so an input can be URL-like without being
 * a GitHub URL. The CLI uses that combination for routing:
 *
 *   - isGitHubUrl → fetch path.
 *   - !isGitHubUrl && isUrlLikeInput → unsupported_url_shape error.
 *   - !isGitHubUrl && !isUrlLikeInput → local-path branch.
 */
export function isUrlLikeInput(s: string): boolean {
  if (!s) return false;
  if (/^https?:\/\//i.test(s)) return true;
  if (/^git@[^:]+:/.test(s)) return true;
  if (/:\/\//.test(s)) return true;
  // Bare hostname prefixes — only for known code-forge hosts, so we
  // don't false-positive on directories that happen to contain a dot
  // (e.g. `node_modules`, `my.git.backup/`). The four hosts here
  // match the supported URL-shape list.
  if (/^(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)\//i.test(s)) return true;
  return false;
}

/**
 * Parse a GitHub tree URL into `{ owner, repo, ref?, subpath? }`.
 *
 * Accepted shapes (trailing slashes and `.git` suffix are stripped):
 *   - `https://github.com/<owner>/<repo>`
 *   - `https://github.com/<owner>/<repo>/tree/<ref>`
 *   - `https://github.com/<owner>/<repo>/tree/<ref>/<subpath...>`
 *
 * Returns null for anything that isn't recognizable — including blob/
 * pull/issues/commit URLs that won't route through the tree API.
 */
export function parseGitHubUrl(input: string): ParsedGitHubUrl | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') return null;
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length < 2) return null;
  const owner = segments[0]!;
  let repo = segments[1]!;
  if (repo.endsWith('.git')) repo = repo.slice(0, -'.git'.length);
  if (!owner || !repo) return null;

  // /<owner>/<repo>
  if (segments.length === 2) return { owner, repo };

  // /<owner>/<repo>/tree/<ref>[/<subpath>...]
  if (segments[2] === 'tree' && segments.length >= 4) {
    const ref = segments[3]!;
    const subpath = segments.slice(4).join('/');
    return { owner, repo, ref, ...(subpath ? { subpath } : {}) };
  }

  return null;
}

/**
 * Result of a successful fetch + extract. `extensionRoot` is the
 * absolute path the analyzer should treat as the extension root
 * (accounts for any subpath in the URL). `cleanup` is idempotent and
 * also runs automatically on process exit / SIGINT / SIGTERM.
 */
export interface FetchedRepo {
  extensionRoot: string;
  /** Absolute path of the created temp directory (parent of `extensionRoot` when there's a subpath). */
  tmpdir: string;
  /** Ref the tarball was actually fetched at (may be the fallback when the URL omitted one). */
  ref: string;
  cleanup: () => void;
}

/**
 * Fetch a GitHub repo as a codeload tarball, extract to a fresh temp
 * directory, and return the extension root (repo root + optional
 * subpath).
 *
 * Options:
 *   - `token`: if provided, sent as `Authorization: Bearer <token>`.
 *     Never logged. Read from `process.env.GITHUB_TOKEN` by the caller.
 *   - `fetchImpl`: injectable for tests. Defaults to the global `fetch`.
 *   - `tmpRootOverride`: injectable for tests. Defaults to `os.tmpdir()`.
 *
 * Throws `GitHubUrlError` for every recognized failure mode; plain
 * errors only for truly unexpected conditions.
 */
export async function fetchGitHubRepo(
  parsed: ParsedGitHubUrl,
  opts: {
    token?: string;
    fetchImpl?: typeof fetch;
    tmpRootOverride?: string;
  } = {},
): Promise<FetchedRepo> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const tmpRoot = opts.tmpRootOverride ?? tmpdir();
  const cleanupsToInstall = ensureProcessCleanupHandlers();
  void cleanupsToInstall; // side-effectful; installs handlers the first time.

  // Build candidate refs. If the URL specified one, use it exclusively.
  // Otherwise try main then master — covers essentially every modern
  // repo without an extra API call (no API dependency).
  const refCandidates = parsed.ref ? [parsed.ref] : ['main', 'master'];

  let lastNotFoundRef: string | undefined;
  for (const ref of refCandidates) {
    const url = `https://codeload.github.com/${parsed.owner}/${parsed.repo}/tar.gz/${encodeURIComponent(
      ref,
    )}`;
    let response: Response;
    try {
      const headers: Record<string, string> = { 'User-Agent': 'chrome-review-cli' };
      if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
      response = await fetchImpl(url, { headers });
    } catch (err) {
      throw new GitHubUrlError(
        'network',
        `Network error fetching tarball: ${err instanceof Error ? err.message : String(err)}. Retry, or analyze locally after cloning.`,
      );
    }

    if (response.status === 401) {
      throw new GitHubUrlError(
        'auth_failed',
        'GITHUB_TOKEN rejected. Verify the token is valid and has `repo` scope for private repos.',
      );
    }
    if (response.status === 403) {
      // Distinguish rate-limit from other 403s via the rate-limit header.
      const remaining = response.headers.get('x-ratelimit-remaining');
      const reset = response.headers.get('x-ratelimit-reset');
      if (remaining === '0' || reset) {
        const resetAt = reset ? new Date(parseInt(reset, 10) * 1000) : undefined;
        const when = resetAt ? ` Resets at ${resetAt.toISOString()}.` : '';
        throw new GitHubUrlError(
          'rate_limited',
          `GitHub rate limit exceeded.${when} Set GITHUB_TOKEN to lift the limit, or wait.`,
          { rateLimitResetAt: resetAt },
        );
      }
      throw new GitHubUrlError(
        'auth_failed',
        `GitHub returned 403 for \`${parsed.owner}/${parsed.repo}\` at ref \`${ref}\`. The repo may be private; set GITHUB_TOKEN with \`repo\` scope.`,
      );
    }
    if (response.status === 404) {
      lastNotFoundRef = ref;
      continue;
    }
    if (!response.ok) {
      throw new GitHubUrlError(
        'network',
        `Unexpected HTTP ${response.status} fetching tarball for \`${parsed.owner}/${parsed.repo}\` at ref \`${ref}\`.`,
      );
    }

    // Got a successful response — extract it.
    if (!response.body) {
      throw new GitHubUrlError('network', 'Empty response body from codeload; retry.');
    }

    const tmpPath = mkdtempSync(join(tmpRoot, 'chrome-review-'));
    trackedTmpDirs.add(tmpPath);
    try {
      await pipeline(
        // Node's fetch body is a Web ReadableStream; convert for pipeline().
        Readable.fromWeb(response.body as never),
        tar.x({ cwd: tmpPath, strip: 1 }),
      );
    } catch (err) {
      removeTmpDir(tmpPath);
      throw new GitHubUrlError(
        'extract',
        `Failed to extract tarball: ${err instanceof Error ? err.message : String(err)}. The repo may have an unusual structure.`,
      );
    }

    // Resolve subpath (if any) inside the extracted repo root.
    let extensionRoot = tmpPath;
    if (parsed.subpath) {
      const candidate = resolve(tmpPath, parsed.subpath);
      // Path-escape guard: the resolved subpath must stay under tmpPath.
      if (!candidate.startsWith(tmpPath + sep) && candidate !== tmpPath) {
        removeTmpDir(tmpPath);
        throw new GitHubUrlError(
          'subpath_missing',
          `Subpath \`${parsed.subpath}\` resolves outside the repo root; rejected.`,
        );
      }
      if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
        const entries = readdirSync(tmpPath).sort().slice(0, 30);
        removeTmpDir(tmpPath);
        throw new GitHubUrlError(
          'subpath_missing',
          `Subpath \`${parsed.subpath}\` not found in \`${parsed.owner}/${parsed.repo}\`@\`${ref}\`. Available top-level entries: ${entries.join(', ')}.`,
          { availableTopLevelEntries: entries },
        );
      }
      extensionRoot = candidate;
    }

    return {
      extensionRoot,
      tmpdir: tmpPath,
      ref,
      cleanup: () => removeTmpDir(tmpPath),
    };
  }

  // Every candidate 404'd.
  const refText = parsed.ref ?? 'main, master (fallback)';
  throw new GitHubUrlError(
    'not_found',
    `Repository \`${parsed.owner}/${parsed.repo}\` not found at ref \`${lastNotFoundRef ?? refText}\`. Check the URL. If this is a private repo, set GITHUB_TOKEN.`,
  );
}

// ---------- Temp-dir lifecycle  ----------

const trackedTmpDirs = new Set<string>();
let processHandlersInstalled = false;

function removeTmpDir(path: string): void {
  trackedTmpDirs.delete(path);
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // Best-effort: the process is likely tearing down. We've already
    // removed the path from the tracking set so we don't double-report.
  }
}

/**
 * Install process-level cleanup handlers the first time a temp dir is
 * created. Idempotent: subsequent calls short-circuit. Returns void;
 * callers use this purely for the side effect.
 *
 * Handlers installed:
 *   - 'exit'                — synchronous; best we can do during normal exit.
 *   - 'SIGINT' / 'SIGTERM'  — remove dirs, then re-raise by calling process.exit(128 + signal).
 *   - 'uncaughtException'   — remove dirs, then re-throw via process.exit(1).
 */
function ensureProcessCleanupHandlers(): void {
  if (processHandlersInstalled) return;
  processHandlersInstalled = true;

  process.on('exit', () => {
    for (const p of trackedTmpDirs) {
      try {
        rmSync(p, { recursive: true, force: true });
      } catch {
        // swallow — the process is exiting anyway.
      }
    }
    trackedTmpDirs.clear();
  });

  const signalHandler = (signal: NodeJS.Signals, exitCode: number): void => {
    for (const p of [...trackedTmpDirs]) removeTmpDir(p);
    // Re-raise by exiting with the conventional 128+signum code.
    process.exit(exitCode);
    void signal;
  };
  process.on('SIGINT', () => signalHandler('SIGINT', 130));
  process.on('SIGTERM', () => signalHandler('SIGTERM', 143));

  process.on('uncaughtException', (err) => {
    for (const p of [...trackedTmpDirs]) removeTmpDir(p);
    // Preserve the original crash signal: re-throw synchronously.
    // Node's default behavior is to print + exit 1; mimic that.
    // eslint-disable-next-line no-console
    console.error(err);
    process.exit(1);
  });
}

/** Test-only: number of live temp dirs currently tracked. */
export function _trackedTmpDirCount(): number {
  return trackedTmpDirs.size;
}

/** Test-only: force-remove all tracked temp dirs. */
export function _forceCleanupAll(): void {
  for (const p of [...trackedTmpDirs]) removeTmpDir(p);
}

/**
 * Test-only: exercise the cleanup logic the process-level signal /
 * `uncaughtException` handlers run, WITHOUT calling `process.exit`.
 * regression coverage added this so `tests/unit/github-url.test.mjs`
 * can assert the cleanup path actually removes tracked temp dirs on
 * each of the four exit modes ('exit', 'SIGINT', 'SIGTERM',
 * 'uncaughtException') without killing the test process. Returns the
 * number of temp dirs removed. NOT part of the public CLI surface.
 */
export function _runCleanupForTest(
  mode: 'exit' | 'SIGINT' | 'SIGTERM' | 'uncaughtException',
): number {
  const count = trackedTmpDirs.size;
  // 'exit' mode mirrors the exit handler's direct iteration (no
  // removeTmpDir call so each entry is deleted AFTER physical cleanup).
  // The other modes mirror signalHandler / uncaughtException, which
  // both delegate per-dir cleanup through removeTmpDir. Net effect is
  // identical: every tracked dir is removed.
  for (const p of [...trackedTmpDirs]) {
    if (mode === 'exit') {
      try {
        rmSync(p, { recursive: true, force: true });
      } catch {
        // same swallow-on-teardown behavior as the real exit handler
      }
    } else {
      removeTmpDir(p);
    }
  }
  if (mode === 'exit') trackedTmpDirs.clear();
  return count;
}

/**
 * Test-only: how many cleanup listeners are currently registered on
 * `process` for each tracked event. regression coverageuses this
 * to assert handler idempotency — calling `ensureProcessCleanupHandlers`
 * twice should NOT double up listeners.
 */
export function _cleanupHandlerCounts(): Record<string, number> {
  return {
    exit: process.listenerCount('exit'),
    SIGINT: process.listenerCount('SIGINT'),
    SIGTERM: process.listenerCount('SIGTERM'),
    uncaughtException: process.listenerCount('uncaughtException'),
  };
}

/** Test-only: force-install the process-level handlers (normally lazy on first fetch). */
export function _ensureCleanupHandlersInstalledForTest(): void {
  ensureProcessCleanupHandlers();
}
