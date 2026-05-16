# Release Runbook

This repo is prepared for a future npm release, but the current public-safe posture is source install or local tarball testing.

## Packages

A release ships four packages in lock-step:

- `chrome-review` — CLI package.
- `@chrome-review/parser` — manifest, entry-point, and AST parser.
- `@chrome-review/rules` — analyzer rules.
- `@chrome-review/types` — shared types and schema version.

The CLI depends on the three internal packages at the same version.

## Pre-Publish Checks

Run from a clean checkout:

```sh
rm -rf node_modules
npm install
npm run build
npm run typecheck
npm run lint
npm run format:check
npm test
NETWORK_TESTS=1 npm test
git status --porcelain
```

Do not publish if any check fails or if the worktree is dirty.

## Local Tarball Smoke Test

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
  "$PACK_DIR"/chrome-review-types-*.tgz \
  "$PACK_DIR"/chrome-review-parser-*.tgz \
  "$PACK_DIR"/chrome-review-rules-*.tgz \
  "$PACK_DIR"/chrome-review-*.tgz
npx chrome-review --help
```

## Publish Sequence

Only publish from a maintainer-controlled machine.

```sh
npm login --scope=@chrome-review
cd packages/types && npm publish && cd -
cd packages/rules && npm publish && cd -
cd packages/parser && npm publish && cd -
cd packages/cli && npm publish && cd -
git tag "vX.Y.Z"
git push origin main
git push origin "vX.Y.Z"
```

After publish, test `npx chrome-review@X.Y.Z` from a clean directory before announcing the release.
