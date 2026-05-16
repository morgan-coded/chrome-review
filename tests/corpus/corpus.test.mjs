import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { analyzeExtensionDir } from '@chrome-review/parser';
import { runRules } from '@chrome-review/rules';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const expectedDir = resolve(repoRoot, 'tests/corpus-expected');
const catalogPath = resolve(repoRoot, 'corpus/catalog.json');

/**
 * Per-entry scoring (PASS / USEFUL / UNHELPFUL) is unchanged. The kill
 * criterion is no longer a flat `good >= 7` — it is BREADTH-FORCING:
 *
 *   1. Shape coverage gate (PRIMARY): every Day-1 shape token is covered
 *      by at least one entry of kind `real` or `real_partial` that scored
 *      PASS or USEFUL. control_fixture and derived_real entries do NOT
 *      count toward this gate — only real / real_partial. Failure prints
 *      missing shapes.
 *
 *   2. Raw PASS|USEFUL floor (RATCHET): total PASS|USEFUL count must not
 *      regress below the historical minimum of 19. Pure safety net; the
 *      shape gate is the real gate.
 *
 *   3. Real-entry floor (RATCHET): real + real_partial entries that PASS
 *      or are USEFUL must be ≥ 5. Stops the corpus from being silently
 *      gutted of real entries to make a shape look "covered" trivially.
 *
 * Catalog (corpus/catalog.json) is the single source of truth for entry
 * `kind` and `shapes` — we cross-reference each expectation file against
 * the catalog by id and fail loudly if an expectation lacks a catalog
 * entry, or vice versa.
 */

const VALID_SHAPES = new Set([
  'popup_only',
  'content_script_heavy',
  'service_worker_heavy',
  'framework_bundled',
  'broad_hosts',
  'narrow_hosts',
  'storage_heavy',
  'declarative_net_request',
  'scripting_execute',
  'declared_unused',
]);

const NON_CONTROL_KINDS = new Set(['real', 'real_partial', 'derived_real']);
const COUNTS_FOR_BREADTH = new Set(['real', 'real_partial']);

const RAW_PASS_USEFUL_FLOOR = 19;
const REAL_PASS_USEFUL_FLOOR = 5;

const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
const catalogById = new Map(catalog.entries.map((e) => [e.id, e]));

// Validate catalog shape tokens once, up-front.
for (const e of catalog.entries) {
  assert.ok(Array.isArray(e.shapes), `catalog entry ${e.id} missing shapes[]`);
  for (const s of e.shapes) {
    assert.ok(
      VALID_SHAPES.has(s),
      `catalog entry ${e.id} has unknown shape token "${s}" (valid: ${[...VALID_SHAPES].sort().join(', ')})`,
    );
  }
}

/**
 * Catalog-level deferral mechanism. When a
 * Day-1 shape genuinely cannot be sourced honestly under documented constraints in the
 * available corpus, it can be listed in `catalog.deferred_shapes` with a
 * reason and a forward plan. The breadth gate then EXCLUDES that shape
 * from the required-coverage check but logs a prominent warning, and a
 * separate test asserts that each deferred entry has both a reason and
 * a plan documented (so the deferral mechanism can't be silently abused
 * to skip work).
 *
 * Tier rationale : a deferred shape is honest non-coverage with a
 * documented next step. It is NOT silent omission; the scorecard
 * explicitly prints DEFERRED [shape] — reason / plan for every entry.
 */
const deferredShapes = Array.isArray(catalog.deferred_shapes) ? catalog.deferred_shapes : [];
const deferredShapeNames = new Set(
  deferredShapes.map((d) => {
    assert.ok(VALID_SHAPES.has(d.shape), `deferred_shapes entry references unknown shape "${d.shape}"`);
    assert.ok(typeof d.reason === 'string' && d.reason.length > 20, `deferred_shapes entry for "${d.shape}" missing a substantive reason`);
    assert.ok(typeof d.plan === 'string' && d.plan.length > 20, `deferred_shapes entry for "${d.shape}" missing a substantive plan`);
    return d.shape;
  }),
);

const expectationFiles = readdirSync(expectedDir).filter((f) => f.endsWith('.json'));
const expectations = expectationFiles.map((f) =>
  JSON.parse(readFileSync(join(expectedDir, f), 'utf8')),
);
const expectationIds = new Set(expectations.map((expected) => expected.id));
for (const id of catalogById.keys()) {
  if (!expectationIds.has(id)) {
    throw new Error(`catalog entry "${id}" has no matching expectation file at tests/corpus-expected/${id}.json`);
  }
}
for (const id of expectationIds) {
  if (!catalogById.has(id)) {
    throw new Error(`expectation file ${id}.json has no catalog entry in corpus/catalog.json`);
  }
}

const cachedResults = new Map();

function getResult(expected, catalogEntry) {
  const cached = cachedResults.get(expected.id);
  if (cached) return cached;

  const extRoot = resolve(repoRoot, expected.path);
  const { report, extras } = analyzeExtensionDir(extRoot);
  const rules = runRules(report, extras.preliminaryRemoteFindings);
  const scorecard = scoreAgainstExpectation(rules, expected, report);

  const result = {
    id: expected.id,
    kind: catalogEntry.kind,
    shapes: catalogEntry.shapes,
    ...scorecard,
  };
  cachedResults.set(expected.id, result);
  return result;
}

function getAllResults() {
  return expectations.map((expected) => {
    const catalogEntry = catalogById.get(expected.id);
    return getResult(expected, catalogEntry);
  });
}

for (const expected of expectations) {
  const catalogEntry = catalogById.get(expected.id);
  test(`corpus: ${expected.id}`, () => {
    const scorecard = getResult(expected, catalogEntry);

    assert.notEqual(
      scorecard.verdict,
      'UNHELPFUL',
      `UNHELPFUL for ${expected.id}: ${scorecard.reasons.join('; ')}`,
    );
  });
}

test('corpus scorecard: breadth gate (every Day-1 shape covered by a real/real_partial PASS|USEFUL entry)', () => {
  const results = getAllResults();
  const goodResults = results.filter((r) => r.verdict === 'PASS' || r.verdict === 'USEFUL');
  const realGood = goodResults.filter((r) => COUNTS_FOR_BREADTH.has(r.kind));

  // For each shape in the canonical vocabulary, find the real/real_partial
  // entries that satisfy it. control_fixture and derived_real entries are
  // intentionally excluded — synthetic single-axis fixtures don't prove the
  // analyzer survives real-world variation.
  const coverage = new Map();
  for (const shape of VALID_SHAPES) coverage.set(shape, []);
  for (const r of realGood) {
    for (const s of r.shapes) {
      if (coverage.has(s)) coverage.get(s).push(r.id);
    }
  }

  // Build the scorecard report (always printed, before any assertion).
  const total = results.length;
  const kindCounts = {};
  for (const r of results) kindCounts[r.kind] = (kindCounts[r.kind] ?? 0) + 1;
  const verdictCounts = { PASS: 0, USEFUL: 0, UNHELPFUL: 0 };
  for (const r of results) verdictCounts[r.verdict]++;

  const shapeLines = [...coverage.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([shape, ids]) => {
      let status;
      if (ids.length > 0) status = `[OK ${ids.length}]`;
      else if (deferredShapeNames.has(shape)) status = '[DEFERRED]';
      else status = '[MISSING ]';
      return `    ${status} ${shape.padEnd(24)} ${ids.join(', ')}`;
    });

  const deferredLines = deferredShapes.map(
    (d) => `    DEFERRED [${d.shape}] — reason: ${d.reason}\n              plan: ${d.plan}`,
  );

  const perEntry = results
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(
      (r) =>
        `    ${r.verdict.padEnd(9)} [${r.kind.padEnd(15)}] ${r.id}` +
        (r.reasons.length ? ' — ' + r.reasons.join('; ') : ''),
    );

  // eslint-disable-next-line no-console
  console.log(
    `\ncorpus scorecard:\n` +
      `  total entries:        ${total}\n` +
      `  by kind:              ${Object.entries(kindCounts).map(([k, n]) => `${k}=${n}`).join(', ')}\n` +
      `  by verdict:           PASS=${verdictCounts.PASS}, USEFUL=${verdictCounts.USEFUL}, UNHELPFUL=${verdictCounts.UNHELPFUL}\n` +
      `  raw PASS|USEFUL:      ${goodResults.length} (floor ${RAW_PASS_USEFUL_FLOOR})\n` +
      `  real+real_partial OK: ${realGood.length} (floor ${REAL_PASS_USEFUL_FLOOR})\n` +
      `  shape coverage (real / real_partial only):\n${shapeLines.join('\n')}\n` +
      (deferredLines.length > 0
        ? `  deferred shapes (honest non-coverage):\n${deferredLines.join('\n')}\n`
        : '') +
      `  per-entry verdicts:\n${perEntry.join('\n')}\n`,
  );

  // Primary gate: shape coverage. Deferred shapes are
  // explicitly excluded from required coverage but are still printed
  // above as DEFERRED [shape] so they cannot rot silently.
  const missing = [...coverage.entries()]
    .filter(([s, ids]) => ids.length === 0 && !deferredShapeNames.has(s))
    .map(([s]) => s)
    .sort();
  assert.equal(
    missing.length,
    0,
    `BREADTH GATE FAILED — Day-1 shapes lack any real/real_partial PASS|USEFUL coverage: ${missing.join(', ')}. Add real corpus entries that cover them, or improve the engine until an existing real entry crosses the bar. control_fixture and derived_real entries do NOT count. To defer a shape with explicit justification (rare; needs justification + plan), add a catalog.deferred_shapes entry.`,
  );
});

test('corpus scorecard: raw PASS|USEFUL floor (≥ 19)', () => {
  const results = getAllResults();
  // Safety net so the breadth gate cannot be quietly satisfied by removing
  // real entries that happen to be marginal.
  const goodCount = results.filter((r) => r.verdict === 'PASS' || r.verdict === 'USEFUL').length;
  assert.ok(
    goodCount >= RAW_PASS_USEFUL_FLOOR,
    `Raw PASS|USEFUL count regressed: ${goodCount} < ${RAW_PASS_USEFUL_FLOOR}.`,
  );
});

test('corpus scorecard: real+real_partial floor (≥ 5)', () => {
  const results = getAllResults();
  const realGood = results.filter(
    (r) =>
      COUNTS_FOR_BREADTH.has(r.kind) && (r.verdict === 'PASS' || r.verdict === 'USEFUL'),
  );
  assert.ok(
    realGood.length >= REAL_PASS_USEFUL_FLOOR,
    `real + real_partial PASS|USEFUL count regressed: ${realGood.length} < ${REAL_PASS_USEFUL_FLOOR}.`,
  );
});

/**
 * regression coverage: extend the corpus runner to
 * machine-assert three additional field categories when expectation
 * files declare them:
 *
 *   - `expectedPartiallyAnalyzedFiles: [{path, reason}]` — exact
 *     set-equality against `report.partiallyAnalyzedFiles`. A silent
 *     drop of an entry, or an unexpected extra entry, fails the
 *     scorecard.
 *   - `expectedPermissionTiers: {[permission]: "HIGH"|"MEDIUM"|"LOW"}`
 *     — for each entry, the permission finding's confidence must
 *     match. Applies to declared_and_used, declared_manifest_wired,
 *     declared_no_evidence, and undeclared_but_used findings alike.
 *   - `expectedApiUsages: [{api, derivedFrom?, escapeForm?}]` — for
 *     each entry, assert that at least one ApiUsage in
 *     `report.apiUsages` matches on `api` AND the declared
 *     `derivedFrom` / `escapeForm` (when specified). Missing fields on
 *     an expectation entry skip the corresponding check.
 *
 * Additive extension: fixtures that don't declare these fields are
 * scored identically to before. Fixtures that declare them get machine
 * enforcement — flipping a single field in control-alias-forms or
 * control-minified-no-map now fails the corpus runner.
 *
 * All new assertions flag the entry as UNHELPFUL (same severity bar as
 * the existing expectedUsedPermissions / expectedHostScopeFindings
 * assertions).
 */
function scoreAgainstExpectation(rules, expected, report) {
  const reasons = [];
  const findingByPerm = new Map(rules.permissionFindings.map((f) => [f.permission, f]));

  // Used permissions should show up with status declared_and_used OR declared_manifest_wired.
  for (const p of expected.expectedUsedPermissions) {
    const f = findingByPerm.get(p);
    if (!f) {
      reasons.push(`missing finding for expected-used "${p}"`);
      continue;
    }
    const ok = f.status === 'declared_and_used' || f.status === 'declared_manifest_wired';
    if (!ok) reasons.push(`"${p}" should be used (got ${f.status}/${f.confidence})`);
  }

  // Unused permissions should be declared_no_evidence with LOW confidence.
  for (const p of expected.expectedUnusedPermissions) {
    const f = findingByPerm.get(p);
    if (!f) {
      reasons.push(`missing finding for expected-unused "${p}"`);
      continue;
    }
    if (f.status !== 'declared_no_evidence') {
      reasons.push(`"${p}" should be declared_no_evidence (got ${f.status})`);
    }
    if (f.confidence !== 'LOW') {
      reasons.push(`"${p}" should be LOW confidence (got ${f.confidence})`);
    }
  }

  // Undeclared-but-used should all be present. Support two expectation forms:
  //   - string: just checks that the permission is reported as undeclared_but_used.
  //   - { permission, confidence }: also asserts the confidence tier (HIGH/MEDIUM/LOW).
  const undeclaredUsedFindings = rules.permissionFindings.filter(
    (f) => f.status === 'undeclared_but_used',
  );
  const undeclaredUsed = undeclaredUsedFindings.map((f) => f.permission);
  const expectedUndeclared = (expected.expectedUndeclaredButUsed ?? []).map((item) =>
    typeof item === 'string' ? { permission: item } : item,
  );
  for (const item of expectedUndeclared) {
    const f = undeclaredUsedFindings.find((x) => x.permission === item.permission);
    if (!f) {
      reasons.push(`expected undeclared_but_used "${item.permission}" not reported`);
      continue;
    }
    if (item.confidence && f.confidence !== item.confidence) {
      reasons.push(
        `"${item.permission}" undeclared_but_used should be ${item.confidence} (got ${f.confidence})`,
      );
    }
  }
  const expectedUndeclaredNames = new Set(expectedUndeclared.map((x) => x.permission));
  for (const p of undeclaredUsed) {
    if (!expectedUndeclaredNames.has(p)) {
      reasons.push(`unexpected undeclared_but_used reported: "${p}"`);
    }
  }

  // Remote-code kinds expected: each must appear at least once.
  const reportedKinds = new Set(rules.remoteCodeFindings.map((f) => f.kind));
  for (const k of expected.expectedRemoteCodeKinds) {
    if (!reportedKinds.has(k)) reasons.push(`expected remote-code kind "${k}" not reported`);
  }

  // Host-scope findings. Normalize expectations to {kind, confidence?} shape.
  const hostScope = rules.hostScopeFindings ?? [];
  const expectedHostScope = (expected.expectedHostScopeFindings ?? []).map((item) =>
    typeof item === 'string' ? { kind: item } : item,
  );
  for (const item of expectedHostScope) {
    const f = hostScope.find((x) => x.kind === item.kind);
    if (!f) {
      reasons.push(`expected host-scope finding "${item.kind}" not reported`);
      continue;
    }
    if (item.confidence && f.confidence !== item.confidence) {
      reasons.push(
        `host-scope "${item.kind}" should be ${item.confidence} (got ${f.confidence})`,
      );
    }
  }
  const expectedHostScopeKinds = new Set(expectedHostScope.map((x) => x.kind));
  for (const f of hostScope) {
    if (!expectedHostScopeKinds.has(f.kind)) {
      reasons.push(`unexpected host-scope finding: "${f.kind}" at ${f.confidence}`);
    }
  }

  // regression coverage: machine-enforced partiallyAnalyzedFiles
  // set-equality. Only runs when the expectation declares the field.
  // Missing-from-parser and unexpected-in-parser entries both fail.
  const partialMismatches = [];
  if (Array.isArray(expected.expectedPartiallyAnalyzedFiles)) {
    const actualKey = (p) => `${p.path}:${p.reason}`;
    const actual = new Set((report.partiallyAnalyzedFiles ?? []).map(actualKey));
    const wanted = new Set(
      expected.expectedPartiallyAnalyzedFiles.map((p) => `${p.path}:${p.reason}`),
    );
    for (const k of wanted) {
      if (!actual.has(k)) {
        const msg = `expected partiallyAnalyzedFiles entry missing: ${k}`;
        reasons.push(msg);
        partialMismatches.push(msg);
      }
    }
    for (const k of actual) {
      if (!wanted.has(k)) {
        const msg = `unexpected partiallyAnalyzedFiles entry present: ${k}`;
        reasons.push(msg);
        partialMismatches.push(msg);
      }
    }
  }

  // regression coverage: machine-enforced per-permission
  // confidence tier. Applies to every finding (declared_and_used,
  // declared_manifest_wired, declared_no_evidence, undeclared_but_used)
  // looked up by permission name.
  const tierMismatches = [];
  if (expected.expectedPermissionTiers && typeof expected.expectedPermissionTiers === 'object') {
    for (const [perm, wantTier] of Object.entries(expected.expectedPermissionTiers)) {
      const f = findingByPerm.get(perm);
      if (!f) {
        const msg = `expectedPermissionTiers references permission "${perm}" but no finding exists`;
        reasons.push(msg);
        tierMismatches.push(msg);
        continue;
      }
      if (f.confidence !== wantTier) {
        const msg = `"${perm}" tier should be ${wantTier} (got ${f.confidence}, status=${f.status})`;
        reasons.push(msg);
        tierMismatches.push(msg);
      }
    }
  }

  // regression coverage: machine-enforced per-usage
  // derivation + escapeForm. An expectedApiUsages entry must match a
  // real ApiUsage on `api` (mandatory) and — when specified — on
  // derivedFrom and escapeForm.
  const apiUsageMismatches = [];
  if (Array.isArray(expected.expectedApiUsages) && report?.apiUsages) {
    for (const want of expected.expectedApiUsages) {
      const matches = report.apiUsages.filter((u) => u.api === want.api);
      if (matches.length === 0) {
        const msg = `expectedApiUsages: no ApiUsage found for api="${want.api}"`;
        reasons.push(msg);
        apiUsageMismatches.push(msg);
        continue;
      }
      // At least one match must satisfy every declared field.
      const satisfying = matches.find(
        (u) =>
          (want.derivedFrom === undefined || u.derivedFrom === want.derivedFrom) &&
          (want.escapeForm === undefined || u.escapeForm === want.escapeForm),
      );
      if (!satisfying) {
        const observed = matches
          .map((u) => `derivedFrom=${u.derivedFrom ?? 'undefined'}/escapeForm=${u.escapeForm ?? 'undefined'}`)
          .join(', ');
        const msg = `expectedApiUsages: api="${want.api}" did not match on derivation (want derivedFrom=${want.derivedFrom ?? '*'}/escapeForm=${want.escapeForm ?? '*'}, observed [${observed}])`;
        reasons.push(msg);
        apiUsageMismatches.push(msg);
      }
    }
  }

  // A HIGH-confidence remote finding that the expectation did not anticipate is
  // tolerated (may be a real issue); we don't penalize.
  // A MEDIUM/LOW unexpected finding is informational.

  // Severity classification:
  //   UNHELPFUL when: expected-used is declared_no_evidence at LOW, OR
  //                   expected-unused is declared_and_used at HIGH, OR
  //                   expected undeclared_but_used is missing, OR
  //                   expected remote-code kind is missing, OR
  //                   expected host-scope finding is missing.
  // On non-control entries (expected.kind ∈ {real, real_partial, derived_real}),
  // confidence-tier mismatch on an undeclared_but_used or host-scope finding is
  // ALSO UNHELPFUL — real/derived entries should not let tier regressions hide.
  const isReal = NON_CONTROL_KINDS.has(expected.kind);

  let unhelpful = false;
  for (const p of expected.expectedUsedPermissions) {
    const f = findingByPerm.get(p);
    if (f && f.status === 'declared_no_evidence' && f.confidence === 'LOW') unhelpful = true;
  }
  for (const p of expected.expectedUnusedPermissions) {
    const f = findingByPerm.get(p);
    if (f && f.status === 'declared_and_used' && f.confidence === 'HIGH') unhelpful = true;
  }
  for (const item of expectedUndeclared) {
    const f = undeclaredUsedFindings.find((x) => x.permission === item.permission);
    if (!f) unhelpful = true;
    else if (isReal && item.confidence && f.confidence !== item.confidence) unhelpful = true;
  }
  for (const k of expected.expectedRemoteCodeKinds) {
    if (!reportedKinds.has(k)) unhelpful = true;
  }
  for (const item of expectedHostScope) {
    const f = hostScope.find((x) => x.kind === item.kind);
    if (!f) unhelpful = true;
    else if (isReal && item.confidence && f.confidence !== item.confidence) unhelpful = true;
  }

  // regression coverage: any mismatch in the new machine-
  // enforced categories is UNHELPFUL. These assertions exist to catch
  // regressions that the old scoring missed, so a miss here matters
  // exactly as much as a missed expectedUsedPermissions finding.
  if (partialMismatches.length > 0) unhelpful = true;
  if (tierMismatches.length > 0) unhelpful = true;
  if (apiUsageMismatches.length > 0) unhelpful = true;

  if (unhelpful) return { verdict: 'UNHELPFUL', reasons };
  if (reasons.length === 0) return { verdict: 'PASS', reasons };
  return { verdict: 'USEFUL', reasons };
}
