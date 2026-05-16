import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import Ajv from 'ajv';
import { analyzeExtensionDir } from '@chrome-review/parser';
import { runRules } from '@chrome-review/rules';
import { REPORT_SCHEMA_VERSION } from '@chrome-review/types';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const schemaPath = resolve(repoRoot, 'packages/cli/schema/report.schema.json');
const expectedDir = resolve(repoRoot, 'tests/corpus-expected');

/**
 * Validate `--json` output against packages/cli/schema/report.schema.json
 * for every corpus entry. The schema is the documented contract for v0.x;
 * any drift between the analyzer's actual JSON and that contract is a
 * regression, even though the schema itself is marked unstable.
 *
 * The CLI just JSON.stringifies the AnalyzerReport, so validating the
 * report object directly is equivalent to validating CLI --json output and
 * avoids spawning child processes per fixture.
 */

const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
const ajv = new Ajv({ allErrors: true, strict: false });
const validate = ajv.compile(schema);

const expectationFiles = readdirSync(expectedDir).filter((f) => f.endsWith('.json'));

// regression coverage: the schema declares a `const schemaVersion`
// that must match the emitted runtime value. Catch drift between the two
// in ONE place — reading the schema itself — so neither side can silently
// fall behind.
test('regression case: schema $id and const match REPORT_SCHEMA_VERSION', () => {
  assert.equal(
    schema.properties?.schemaVersion?.const,
    REPORT_SCHEMA_VERSION,
    'schema.properties.schemaVersion.const must equal REPORT_SCHEMA_VERSION exported from @chrome-review/types',
  );
  assert.match(
    schema.$id,
    new RegExp(`report-${REPORT_SCHEMA_VERSION.replace(/\\./g, '\\\\.')}\\.json$`),
    `schema $id must end in report-${REPORT_SCHEMA_VERSION}.json`,
  );
});

for (const file of expectationFiles) {
  const expected = JSON.parse(readFileSync(join(expectedDir, file), 'utf8'));
  test(`json-schema: ${expected.id} report validates`, () => {
    const extRoot = resolve(repoRoot, expected.path);
    const { report, extras } = analyzeExtensionDir(extRoot);
    const rules = runRules(report, extras.preliminaryRemoteFindings);
    const fullReport = { schemaVersion: REPORT_SCHEMA_VERSION, parser: report, rules };

    // Round-trip through JSON to mirror CLI --json behavior precisely
    // (drops undefined, normalizes anything non-JSON-safe).
    const roundTripped = JSON.parse(JSON.stringify(fullReport));

    const ok = validate(roundTripped);
    if (!ok) {
      const errors = (validate.errors ?? [])
        .slice(0, 8)
        .map((e) => `  ${e.instancePath || '<root>'}: ${e.message} ${JSON.stringify(e.params)}`)
        .join('\n');
      assert.fail(
        `Report for ${expected.id} does not match packages/cli/schema/report.schema.json:\n${errors}` +
          (validate.errors && validate.errors.length > 8
            ? `\n  …and ${validate.errors.length - 8} more errors`
            : ''),
      );
    }
  });
}
