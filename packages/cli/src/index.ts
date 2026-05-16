#!/usr/bin/env node
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { analyzeExtensionDir } from '@chrome-review/parser';
import { runRules } from '@chrome-review/rules';
import { REPORT_SCHEMA_VERSION, type AnalyzerReport } from '@chrome-review/types';
import { formatReport } from './format.js';
import {
  GitHubUrlError,
  fetchGitHubRepo,
  isGitHubUrl,
  isUrlLikeInput,
  parseGitHubUrl,
  type FetchedRepo,
} from './github-url.js';

const USAGE = `Usage: chrome-review <path-or-github-url>

Analyze a local unpacked Manifest V3 Chrome extension directory, or a
public GitHub repository containing one.

Inputs:
  <path>                         Local directory containing manifest.json.
  https://github.com/<o>/<r>     Default branch (tries 'main', then 'master').
  .../tree/<ref>                 Specific branch, tag, or commit SHA.
  .../tree/<ref>/<subpath>       Subtree analyzed as the extension root.

Static analysis only — no extension code is executed.
The only outbound HTTP request the CLI makes is a codeload tarball
fetch against github.com when given a GitHub URL. No telemetry.

Environment:
  GITHUB_TOKEN   If set, sent as \`Authorization: Bearer <token>\` on the
                 tarball fetch. Required for private repos and lifts the
                 unauthenticated rate limit. Never logged.

Options:
  --json        Emit the full analyzer report as JSON.
  -h, --help    Show this help.
`;

async function main(argv: string[]): Promise<number> {
  const args = argv.slice(2);
  let json = false;
  const positional: string[] = [];

  for (const a of args) {
    if (a === '-h' || a === '--help') {
      process.stdout.write(USAGE);
      return 0;
    } else if (a === '--json') {
      json = true;
    } else if (a.startsWith('--')) {
      process.stderr.write(`Unknown option: ${a}\n\n${USAGE}`);
      return 2;
    } else {
      positional.push(a);
    }
  }

  if (positional.length !== 1) {
    process.stderr.write(`Expected exactly one <path-or-github-url> argument.\n\n${USAGE}`);
    return 2;
  }

  const input = positional[0]!;

  // Route: GitHub URL → fetch + extract, then analyze the local path.
  // URL-like but not a supported GitHub URL → specific error (regression case /
  // URL-shape contract). Otherwise → local path.
  let targetDir: string;
  let fetched: FetchedRepo | null = null;
  if (isGitHubUrl(input)) {
    const parsed = parseGitHubUrl(input);
    if (!parsed) {
      process.stderr.write(
        `Invalid GitHub URL: ${input}\n` +
          `Accepted shapes:\n` +
          `  https://github.com/<owner>/<repo>\n` +
          `  https://github.com/<owner>/<repo>/tree/<ref>\n` +
          `  https://github.com/<owner>/<repo>/tree/<ref>/<subpath>\n`,
      );
      return 2;
    }
    try {
      fetched = await fetchGitHubRepo(parsed, {
        ...(process.env.GITHUB_TOKEN ? { token: process.env.GITHUB_TOKEN } : {}),
      });
      targetDir = fetched.extensionRoot;
    } catch (err) {
      if (err instanceof GitHubUrlError) {
        process.stderr.write(`${err.message}\n`);
        return 2;
      }
      process.stderr.write(
        `Unexpected error fetching GitHub repo: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return 1;
    }
  } else if (isUrlLikeInput(input)) {
    // regression coverage: URL-shaped inputs that
    // aren't a supported GitHub HTTPS URL (wrong host, SSH-style git
    // addresses, http://, .git suffix, bare-hostname shortcuts)
    // produce a specific error instead of falling through to
    // `Path is not a directory`.
    //
    // regression coverage: when the input IS an
    // https://github.com/... URL but uses an unsupported path
    // structure (/pull/, /blob/, /issues/, /releases/, /wiki/, a
    // .git suffix, etc.), emit a GitHub-specific message that
    // explicitly calls out the unsupported page categories. Other
    // URL shapes keep the generic message.
    const isGitHubHost = /^https:\/\/github\.com\//i.test(input);
    if (isGitHubHost) {
      process.stderr.write(
        `Unsupported GitHub URL shape: ${input}\n` +
          `chrome-review accepts only these GitHub HTTPS URL formats:\n` +
          `  https://github.com/<owner>/<repo>\n` +
          `  https://github.com/<owner>/<repo>/tree/<ref>\n` +
          `  https://github.com/<owner>/<repo>/tree/<ref>/<subpath>\n` +
          `Links to issues, pull requests, blobs, releases, and other GitHub pages are not supported.\n`,
      );
    } else {
      process.stderr.write(
        `Unsupported URL shape: ${input}\n` +
          `chrome-review supports only these GitHub HTTPS URL formats:\n` +
          `  https://github.com/<owner>/<repo>\n` +
          `  https://github.com/<owner>/<repo>/tree/<ref>\n` +
          `  https://github.com/<owner>/<repo>/tree/<ref>/<subpath>\n` +
          `For local analysis, provide a directory path instead.\n`,
      );
    }
    return 2;
  } else {
    targetDir = resolve(input);
    if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
      process.stderr.write(`Path is not a directory: ${targetDir}\n`);
      return 2;
    }
  }

  let report: AnalyzerReport;
  try {
    const { report: parserReport, extras } = analyzeExtensionDir(targetDir);
    const rules = runRules(parserReport, extras.preliminaryRemoteFindings);
    report = { schemaVersion: REPORT_SCHEMA_VERSION, parser: parserReport, rules };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // regression coverage: when the analysis failure came from a
    // fetched GitHub repo and the root cause is a missing
    // manifest.json, upgrade the generic ENOENT text to a specific
    // "this isn't an MV3 extension repo / check the subpath" message.
    // Detection matches both `manifest.json is not valid JSON` (wraps
    // a parse error) and raw ENOENT for manifest.json. Local-path
    // analysis failures keep the generic message because the caller
    // already knows they pointed at a directory on disk.
    if (fetched && /manifest\.json/.test(msg) && /ENOENT|not valid JSON|no such file/i.test(msg)) {
      const where =
        fetched.extensionRoot === fetched.tmpdir ? 'repo root' : 'the requested subpath';
      process.stderr.write(
        `Fetched repository does not contain a Chrome extension manifest.json at ${where}.\n` +
          `Verify this is an MV3 extension repo. If the extension lives in a subdirectory,\n` +
          `use the /tree/<ref>/<subpath> URL form.\n`,
      );
      fetched.cleanup();
      return 2;
    }
    process.stderr.write(`Analysis failed: ${msg}\n`);
    if (fetched) fetched.cleanup();
    return 1;
  }

  if (json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(formatReport(report) + '\n');
  }

  if (fetched) fetched.cleanup();

  // Exit code policy:
  //  0 — analyzer ran cleanly; informational output.
  //  1 — analyzer ran and found at least one HIGH-confidence undeclared permission
  //      or HIGH-confidence remote-hosted-code finding.
  //  2 — usage / input error (including actionable GitHub URL ingestion failures).
  const hardFindings =
    report.rules.permissionFindings.some(
      (f) => f.status === 'undeclared_but_used' && f.confidence === 'HIGH',
    ) || report.rules.remoteCodeFindings.some((f) => f.confidence === 'HIGH');
  return hardFindings ? 1 : 0;
}

main(process.argv).then(
  (code) => process.exit(code),
  (err) => {
    // Defensive: main() swallows expected errors. Anything that escapes
    // is unexpected — print and exit 1 so the shell sees a failure.
    process.stderr.write(`Unexpected error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
