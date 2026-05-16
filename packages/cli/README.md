# `chrome-review` CLI

Static analyzer CLI for unpacked Manifest V3 Chrome extensions. No extension code is executed. No telemetry is sent. The only outbound request is a `github.com` codeload tarball fetch when the input is a GitHub URL.

## Invocations

```sh
# Local unpacked extension directory
npx chrome-review ./path/to/extension

# Public GitHub repo, default branch
npx chrome-review https://github.com/<owner>/<repo>

# Specific branch, tag, or commit SHA
npx chrome-review https://github.com/<owner>/<repo>/tree/<ref>

# Specific ref + subpath as the extension root
npx chrome-review https://github.com/<owner>/<repo>/tree/<ref>/<subpath>
```

In a cloned workspace, `npx chrome-review <input>` resolves to the local workspace-installed binary after `npm install && npm run build`.

## Private-Beta Tarball Install

The private beta can be tested through local `npm pack` tarballs. Install all four packages together because the CLI depends on the parser, rules, and types packages by package name:

```sh
npm run build
PACK_DIR=$(mktemp -d)
npm pack --pack-destination "$PACK_DIR" \
  --workspace @chrome-review/types \
  --workspace @chrome-review/parser \
  --workspace @chrome-review/rules \
  --workspace chrome-review

SMOKE_DIR=$(mktemp -d)
cd "$SMOKE_DIR"
npm init -y
npm install \
  "$PACK_DIR"/chrome-review-types-0.1.0.tgz \
  "$PACK_DIR"/chrome-review-parser-0.1.0.tgz \
  "$PACK_DIR"/chrome-review-rules-0.1.0.tgz \
  "$PACK_DIR"/chrome-review-0.1.0.tgz
npx chrome-review /absolute/path/to/unpacked-extension
npx chrome-review --json /absolute/path/to/unpacked-extension
```

This is a private-beta packaging path only. It is not a public npm publish flow and does not promise a stable 1.0 JSON contract.

## Environment

| Variable       | Purpose                                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------------------------ |
| `GITHUB_TOKEN` | Optional bearer token for GitHub codeload requests. Useful for private repos and higher rate limits. Never logged. |

No config file is read. The CLI does not use `~/.chrome-review/*` or any similar home-directory state.

## GitHub URL Lifecycle

When the input is a GitHub URL, the CLI:

1. Parses `{owner, repo, ref?, subpath?}`.
2. Fetches the codeload tarball through Node's native `fetch`.
3. Extracts it into a fresh temp directory.
4. Analyzes the repo or subpath exactly like a local directory.
5. Cleans up the temp directory on success and typed failure paths.

Known limitations: no request timeout, no tarball size cap, and no automatic retry yet.

## Exit Codes

| Exit | Meaning                                                        |
| ---: | -------------------------------------------------------------- |
|  `0` | Analysis completed and no HIGH findings were present.          |
|  `1` | A HIGH finding was present, or an analysis exception occurred. |

CI scripts that need to distinguish those cases should inspect `--json`: a HIGH finding produces a valid report, while an exception does not.

## JSON Output

`--json` prints one object conforming to [`schema/report.schema.json`](./schema/report.schema.json).

The schema is 0.x and unstable. Field additions, renames, and removals can occur before 1.0. Every report carries a `schemaVersion` field so downstream tools can branch on the output shape.

Current schema version: `0.3.1`.

Important current fields:

- `parser.manifest` — declared permissions, host permissions, and manifest-wired entry points.
- `parser.entryPoints` — files walked from the manifest.
- `permissionFindings` — declared/used/unknown permission analysis.
- `remoteCodeFindings` — remote-hosted-code and eval-like risks.
- `hostPermissionFindings` — broad-host evidence and caveats.
- `caveats` — honest limitations such as partially analyzed bundles.

The schema is validated against corpus output in CI.
