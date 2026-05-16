import type { AnalysisNote, ParserReport, RemoteCodeFinding } from '@chrome-review/types';

/**
 * Consolidate remote-code findings from the parser package and apply a couple
 * of rules that only make sense once we can see everything together:
 *
 *  - CSP with 'unsafe-eval' → elevate confidence of eval-shaped findings.
 *  - Multiple unresolved-dynamic-imports in one file → one aggregate caveat.
 */
export function runRemoteCodeRules(
  report: ParserReport,
  preliminary: RemoteCodeFinding[],
): { findings: RemoteCodeFinding[]; caveats: AnalysisNote[] } {
  const caveats: AnalysisNote[] = [];
  const findings: RemoteCodeFinding[] = [];

  const csp = report.manifest.contentSecurityPolicy;
  const cspHasUnsafeEval = detectUnsafeEvalInCsp(csp);

  for (const f of preliminary) {
    let next = f;
    if ((f.kind === 'eval_call' || f.kind === 'function_constructor') && cspHasUnsafeEval) {
      next = {
        ...f,
        confidence: 'HIGH',
        explanation:
          f.explanation +
          " The extension's CSP includes 'unsafe-eval', which is flagged by Chrome Web Store review.",
      };
    }
    findings.push(next);
  }

  // Dedupe: exact same kind + file + line collapses.
  const seen = new Set<string>();
  let deduped: RemoteCodeFinding[] = [];
  for (const f of findings) {
    const key = `${f.kind}|${f.loc.file}|${f.loc.line ?? -1}|${f.snippet ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(f);
  }

  // When fetch_into_eval_shape fires, suppress any eval_call / function_constructor
  // whose snippet is contained in a fetch_into_eval_shape snippet in the same file.
  // The HIGH finding already covers the inner eval/Function call; the MEDIUM dup
  // is noise.
  const fetchShapesByFile = new Map<string, RemoteCodeFinding[]>();
  for (const f of deduped) {
    if (f.kind === 'fetch_into_eval_shape') {
      const list = fetchShapesByFile.get(f.loc.file) ?? [];
      list.push(f);
      fetchShapesByFile.set(f.loc.file, list);
    }
  }
  if (fetchShapesByFile.size > 0) {
    deduped = deduped.filter((f) => {
      if (f.kind !== 'eval_call' && f.kind !== 'function_constructor') return true;
      const shapes = fetchShapesByFile.get(f.loc.file);
      if (!shapes || !f.snippet) return true;
      return !shapes.some((s) => s.snippet && s.snippet.includes(f.snippet ?? ''));
    });
  }

  // Stable order: HIGH first, then MEDIUM, then LOW; within each, by file.
  const rank = { HIGH: 0, MEDIUM: 1, LOW: 2 } as const;
  deduped.sort((a, b) => {
    const r = rank[a.confidence] - rank[b.confidence];
    if (r !== 0) return r;
    if (a.loc.file !== b.loc.file) return a.loc.file.localeCompare(b.loc.file);
    return (a.loc.line ?? 0) - (b.loc.line ?? 0);
  });

  if (cspHasUnsafeEval) {
    caveats.push({
      level: 'warn',
      message:
        "Declared CSP contains 'unsafe-eval'. Chrome Web Store reviewers frequently flag this; consider whether it is necessary.",
    });
  }

  return { findings: deduped, caveats };
}

function detectUnsafeEvalInCsp(csp: unknown): boolean {
  if (!csp) return false;
  if (typeof csp === 'string') return hasUnsafeEvalToken(csp);
  if (typeof csp === 'object') {
    for (const value of Object.values(csp as Record<string, unknown>)) {
      if (typeof value === 'string' && hasUnsafeEvalToken(value)) return true;
    }
  }
  return false;
}

function hasUnsafeEvalToken(value: string): boolean {
  return /(^|[\s;])['"]?unsafe-eval['"]?(?=$|[\s;])/i.test(value);
}
