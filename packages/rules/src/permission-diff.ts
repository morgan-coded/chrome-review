import type {
  AnalysisNote,
  ApiUsage,
  ConfidenceLevel,
  DnrRuleSetSummary,
  ParserReport,
  PermissionFinding,
} from '@chrome-review/types';
import {
  NAMESPACE_TO_PERMISSIONS,
  NAMESPACE_WITHOUT_PERMISSION,
  PERMISSION_DECLARATIVE_ONLY,
  PERMISSION_NOTES,
  PERMISSION_NOT_REQUIRED_WHEN_ONLY_USED,
  PERMISSION_PARTIAL_FAMILIES,
  PERMISSION_USAGE_NUANCED,
  isKnownPermissionFamily,
} from './permission-map.js';

/**
 * Produce one finding per declared permission plus one per permission the
 * analyzer believes is required but not declared.
 *
 * Confidence rules:
 *   HIGH   — explicit chrome.* usage maps to this permission.
 *   MEDIUM — activeTab + scripting.executeScript, or manifest-wired content
 *            scripts (not a named permission but useful context), or a
 *            declared permission whose namespace we saw only in unresolved
 *            files.
 *   LOW    — declared, no evidence found; or declared in an unsupported
 *            family; or evidence only from an unparseable file.
 */
export function runPermissionDiff(report: ParserReport): {
  findings: PermissionFinding[];
  caveats: AnalysisNote[];
} {
  const caveats: AnalysisNote[] = [];
  const findings: PermissionFinding[] = [];

  const declared = new Map<string, { loc: PermissionFinding['declaredAt'] }>();
  for (const p of report.manifest.permissions) {
    declared.set(p.value, { loc: p.loc });
  }

  const evidenceByFamily = new Map<string, ApiUsage[]>();
  const evidenceByUnsupportedNamespace = new Map<string, ApiUsage[]>();
  const unsupportedNamespacesSeen = new Set<string>();
  for (const usage of report.apiUsages) {
    const ns = usage.namespace;
    if (NAMESPACE_WITHOUT_PERMISSION.has(ns)) continue;
    const perms = NAMESPACE_TO_PERMISSIONS[ns];
    if (!perms) {
      unsupportedNamespacesSeen.add(ns);
      const list = evidenceByUnsupportedNamespace.get(ns) ?? [];
      list.push(usage);
      evidenceByUnsupportedNamespace.set(ns, list);
      continue;
    }
    for (const p of perms) {
      const list = evidenceByFamily.get(p) ?? [];
      list.push(usage);
      evidenceByFamily.set(p, list);
    }
  }

  const anyUnparseable = report.unparseableFiles.length > 0;

  // --- Findings for declared permissions ---
  for (const [perm, { loc }] of declared) {
    if (!isKnownPermissionFamily(perm)) {
      // Chrome's permission names are 1:1 with their chrome.<name>.* namespaces
      // in practice. If we saw chrome.<perm>.* usage but haven't curated a
      // mapping for this family, match by name and report MEDIUM (not HIGH —
      // the match is inferred from naming convention, not a curated rule).
      const namespaceEvidence = evidenceByUnsupportedNamespace.get(perm);
      if (namespaceEvidence && namespaceEvidence.length > 0) {
        findings.push({
          permission: perm,
          declaredAt: loc,
          status: 'declared_and_used',
          confidence: 'MEDIUM',
          evidence: namespaceEvidence.slice(0, 8),
          note: `Detected chrome.${perm}.* usage matching the declared permission by name. This permission family is outside the analyzer's initial curated set, so the match is inferred (MEDIUM, not HIGH). Review whether any other APIs in this family are used.`,
        });
        continue;
      }
      findings.push({
        permission: perm,
        declaredAt: loc,
        status: 'declared_unknown_family',
        confidence: 'LOW',
        evidence: [],
        note: "This permission family is declared but not in the analyzer's initial supported set; coverage is partial. Review manually.",
      });
      continue;
    }

    const evidence = evidenceByFamily.get(perm) ?? [];

    // declarative-only permissions (e.g. unlimitedStorage)
    // have no chrome.* surface. Reporting them as declared_no_evidence
    // would be a false negative — declaring the permission IS the
    // implementation. Tier rationale : we know there's no API to
    // call, so absence of API usage is the expected state; emit
    // declared_manifest_wired at LOW with the explanatory note.
    const declarativeOnly = PERMISSION_DECLARATIVE_ONLY[perm];
    if (declarativeOnly) {
      findings.push({
        permission: perm,
        declaredAt: loc,
        status: 'declared_manifest_wired',
        confidence: 'LOW',
        evidence: [],
        note: declarativeOnly.note,
      });
      continue;
    }

    // families with unreliable static detection
    // (clipboardRead/clipboardWrite use navigator.clipboard, not
    // chrome.*). Tier rationale : the absence of a chrome.* call
    // here is NOT evidence that the permission is unused — real usage
    // happens via DOM APIs we don't statically inspect. Emit at LOW with
    // an explicit "partial coverage" note rather than overclaiming.
    const partial = PERMISSION_PARTIAL_FAMILIES[perm];
    if (partial) {
      findings.push({
        permission: perm,
        declaredAt: loc,
        status: 'declared_manifest_wired',
        confidence: 'LOW',
        evidence: [],
        note: partial.note,
      });
      continue;
    }

    // Special case: activeTab is rarely used as chrome.activeTab.*. It grants
    // implicit tab access on user gesture. Manifest-wired content scripts /
    // scripting.executeScript usage is relevant context.
    if (perm === 'activeTab') {
      const scriptingEvidence = evidenceByFamily.get('scripting') ?? [];
      if (scriptingEvidence.length > 0) {
        findings.push({
          permission: perm,
          declaredAt: loc,
          status: 'declared_manifest_wired',
          confidence: 'MEDIUM',
          evidence: scriptingEvidence.slice(0, 5),
          note: 'activeTab is typically paired with chrome.scripting.executeScript or chrome.tabs.* on user gesture. scripting usage was detected, which is consistent with activeTab.',
        });
        continue;
      }
      const tabsEvidence = evidenceByFamily.get('tabs') ?? [];
      const note =
        tabsEvidence.length > 0
          ? 'activeTab is declared and chrome.tabs.* usage was detected, but no chrome.scripting.executeScript evidence was found. activeTab can still be intentional for user-gesture tab access; review manually.'
          : 'activeTab is declared but no chrome.scripting.* or chrome.tabs.* usage was detected. Either it is unused, or usage occurs in code the analyzer could not parse.';
      findings.push({
        permission: perm,
        declaredAt: loc,
        status: 'declared_no_evidence',
        confidence: 'LOW',
        evidence: [],
        note,
      });
      continue;
    }

    if (evidence.length > 0) {
      // Tier rationale:
      //   Confidence depends on the BEST evidence quality. If at least
      //   one usage was detected directly (chrome.X.Y) or via in-file
      //   alias / destructure (HIGH-quality forms), the permission
      //   finding stays HIGH. When every piece of evidence is indirect,
      //   we degrade to MEDIUM with a specific note that tells the
      //   truth about WHICH indirect form was detected — cross-module
      //   re-exports, escape-scope bindings, or a mix. The previous
      //   single-note path used to conflate cross-module and escape-scope as
      //   "cross-module re-exported aliases"; this branch keeps those
      //   explanations separate.
      let tier = bestUsageTier(evidence);
      const allCrossModule = evidence.every((u) => u.derivedFrom === 'cross_module');
      const allEscapeScope = evidence.every((u) => u.derivedFrom === 'escape_scope');
      const allIndirect = evidence.every(
        (u) => u.derivedFrom === 'cross_module' || u.derivedFrom === 'escape_scope',
      );
      const countPhrase = `${evidence.length} call site${evidence.length === 1 ? '' : 's'}`;
      let baseNote: string;
      if (allCrossModule) {
        baseNote = `Detected ${countPhrase} matching this permission family, but all evidence is via cross-module re-exported aliases. The binding mapping is statically traceable but crossed a module boundary; review to confirm.`;
      } else if (allEscapeScope) {
        // regression coverage: name the specific escape form(s)
        // observed so the user can tell WHICH escape shape triggered
        // the MEDIUM downgrade. Every usage carries its own escapeForm
        // (set at the detection site in parser ast-walker.ts); the
        // rationale lists every distinct form seen in this evidence set.
        const forms = [
          ...new Set(
            evidence.map((u) => u.escapeForm).filter((f): f is NonNullable<typeof f> => !!f),
          ),
        ];
        const formPhrase =
          forms.length === 0
            ? 'form: unspecified'
            : forms.length === 1
              ? `form: ${forms[0]}`
              : `forms: ${forms.join(', ')}`;
        baseNote = `Detected ${countPhrase} matching this permission family, but all evidence is via bindings that escaped the provably-immutable top-level-const model (${formPhrase}). The analyzer trusts the syntactic mapping enough to emit the finding but reports it at MEDIUM because the binding is no longer statically provable.`;
      } else if (allIndirect) {
        baseNote = `Detected ${countPhrase} matching this permission family, but all evidence is indirect — a mix of cross-module re-exports and escape-scope bindings. Tier degraded to MEDIUM; review to confirm.`;
      } else {
        baseNote = `Detected ${countPhrase} matching this permission family.`;
      }
      // regression coverage: cap tier at MEDIUM when
      // evidence comes (in whole or in part) from a partially-analyzed
      // file with a non-`source_map_resolved` reason. Source-map-
      // resolved files were already remapped to their original source
      // positions in the parser; their evidence is full-confidence and
      // is NOT capped here. See docs/confidence-tiering.md for the
      // restated rule.
      const partialCap = computePartialCap(report, evidence);
      let cappedNote = baseNote;
      if (tier === 'HIGH' && partialCap.shouldCap) {
        tier = 'MEDIUM';
        cappedNote = `${baseNote} ${partialCap.note}`;
      }
      const familyNote = PERMISSION_NOTES[perm];
      findings.push({
        permission: perm,
        declaredAt: loc,
        status: 'declared_and_used',
        confidence: tier,
        evidence: evidence.slice(0, 8),
        note: familyNote ? `${cappedNote} ${familyNote}` : cappedNote,
      });
      continue;
    }

    // Special case: declarativeNetRequest can be used purely via
    // manifest-wired rule_resources JSON, without any chrome.declarativeNetRequest.*
    // API calls in code. If declared AND the manifest wires rule_resources,
    // that is real evidence of use, even though no API is called.
    if (perm === 'declarativeNetRequest') {
      const rrs = report.manifest.declarativeNetRequestRuleResources;
      if (rrs.length > 0) {
        const summaries = report.dnrRuleSets ?? [];
        const parsed = summaries.filter((s) => s.status === 'parsed');
        const totalRules = parsed.reduce((n, s) => n + s.ruleCount, 0);
        const actionMix = mergeActionCounts(parsed);
        const bad = summaries.filter((s) => s.status !== 'parsed');

        const parts: string[] = [];
        parts.push(
          `declarativeNetRequest is wired via declarative_net_request.rule_resources in the manifest (${rrs.length} rule resource${rrs.length === 1 ? '' : 's'}: ${truncList(
            rrs.map((r) => `"${r.value}"`),
            5,
          )}).`,
        );
        if (parsed.length > 0) {
          const actionSummary = Object.entries(actionMix)
            .sort((a, b) => b[1] - a[1])
            .map(([k, n]) => `${n} ${k}`)
            .join(', ');
          parts.push(
            `Parsed ${parsed.length} rule file${parsed.length === 1 ? '' : 's'} containing ${totalRules} rule${totalRules === 1 ? '' : 's'}${actionSummary ? ` (${actionSummary})` : ''}.`,
          );
        }
        if (bad.length > 0) {
          const byStatus = groupBy(bad, (s) => s.status);
          const reasonParts: string[] = [];
          for (const [status, list] of Object.entries(byStatus)) {
            const paths = list.map((s) => `"${s.path}"`);
            reasonParts.push(`${list.length} ${status} (${truncList(paths, 3)})`);
          }
          parts.push(`Could not read or parse: ${reasonParts.join('; ')}.`);
        }
        parts.push(
          'The extension drives blocking/redirect behavior declaratively without calling chrome.declarativeNetRequest.* at runtime.',
        );

        findings.push({
          permission: perm,
          declaredAt: loc,
          status: 'declared_manifest_wired',
          confidence: 'MEDIUM',
          evidence: [],
          note: parts.join(' '),
        });
        continue;
      }
    }

    findings.push({
      permission: perm,
      declaredAt: loc,
      status: 'declared_no_evidence',
      confidence: 'LOW',
      evidence: [],
      note: anyUnparseable
        ? 'Declared but no chrome/browser usage was detected. Some files could not be parsed (bundled/minified); evidence may exist there.'
        : 'Declared but no chrome/browser usage was detected. Either it is unused, or usage occurs in code the analyzer could not reach.',
    });
  }

  // --- Findings for permissions used but not declared ---
  for (const [family, evidence] of evidenceByFamily) {
    if (declared.has(family)) continue;
    // Skip families that do not require declaration even when used
    // (e.g. chrome.runtime.* is generally free).
    if (PERMISSION_NOT_REQUIRED_WHEN_ONLY_USED.has(family)) continue;
    // activeTab is implicit on chrome.scripting.*/chrome.tabs.* — we do NOT
    // flag undeclared activeTab automatically because the real permission
    // would be `scripting` or `tabs`, which we are already reporting.
    const nuanced = PERMISSION_USAGE_NUANCED[family];
    if (nuanced) {
      findings.push({
        permission: family,
        status: 'undeclared_but_used',
        confidence: 'MEDIUM',
        evidence: evidence.slice(0, 8),
        note: nuanced.note,
      });
      continue;
    }
    findings.push({
      permission: family,
      status: 'undeclared_but_used',
      confidence: 'HIGH',
      evidence: evidence.slice(0, 8),
      note: 'API usage was detected, but this permission is not declared in the manifest. This is static evidence of a likely permission mismatch that may cause runtime failures or Chrome Web Store review concern; verify the manifest declares the required capability or that the API is covered another way.',
    });
  }

  // Don't double-report namespaces that were absorbed into a declared-permission
  // finding via name-match auto-inference.
  const absorbedByDeclared = new Set(
    findings
      .filter((f) => f.status === 'declared_and_used' && !isKnownPermissionFamily(f.permission))
      .map((f) => f.permission),
  );
  const remainingUnsupported = [...unsupportedNamespacesSeen].filter(
    (ns) => !absorbedByDeclared.has(ns),
  );
  if (remainingUnsupported.length > 0) {
    caveats.push({
      level: 'info',
      message: `Observed chrome.*/browser.* namespaces outside the initial supported set: ${remainingUnsupported.sort().join(', ')}. These are not mapped to permissions in this build.`,
    });
  }

  if (anyUnparseable) {
    caveats.push({
      level: 'warn',
      message: `${report.unparseableFiles.length} file(s) could not be parsed (bundled/minified/unsupported syntax). Permission-usage evidence from those files is missing.`,
    });
  }

  // Sort: undeclared_but_used first, then declared, alphabetically within.
  findings.sort((a, b) => {
    const aw = a.status === 'undeclared_but_used' ? 0 : 1;
    const bw = b.status === 'undeclared_but_used' ? 0 : 1;
    if (aw !== bw) return aw - bw;
    return a.permission.localeCompare(b.permission);
  });

  return { findings, caveats };
}

function mergeActionCounts(summaries: DnrRuleSetSummary[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of summaries) {
    for (const [k, v] of Object.entries(s.actionTypes)) {
      out[k] = (out[k] ?? 0) + v;
    }
  }
  return out;
}

/** Join up to `n` items with ", "; append "…and N more" if over. */
function truncList(items: string[], n: number): string {
  if (items.length <= n) return items.join(', ');
  const head = items.slice(0, n).join(', ');
  return `${head}, …and ${items.length - n} more`;
}

function groupBy<T, K extends string>(arr: T[], key: (t: T) => K): Record<K, T[]> {
  const out = {} as Record<K, T[]>;
  for (const x of arr) {
    const k = key(x);
    (out[k] ??= []).push(x);
  }
  return out;
}

/**
 * Map a single ApiUsage's derivedFrom to a confidence tier.
 *
 * Tier rules (restated in docs/confidence-tiering.md):
 *   - 'direct' (chrome.tabs.query) → HIGH. Source is unambiguous.
 *   - 'local_alias' (const c = chrome; c.tabs.query) → HIGH. const at
 *     top-level scope is immutable; alias resolution is mechanical.
 *   - 'destructure' (const { tabs } = chrome; tabs.query) → HIGH. Same
 *     immutability argument.
 *   - 'cross_module' (import { tabs } from './helpers.js' where helpers
 *     export const tabs = chrome.tabs) → MEDIUM. The binding crossed a
 *     module boundary; the mapping is statically traceable but the
 *     importer can't see the definition without re-traversing the source.
 *   - 'escape_scope' → MEDIUM. Binding left the provably-immutable
 *     top-level-const model. Detected forms:
 *       * top-level let/var (collectEscapeScopeAliases),
 *       * function-scope / block-scope const (collectEscapeScopeAliases),
 *       * object-property store like `obj.api = chrome` resolved via
 *         the per-file escapeMemberAliases map
 *         (collectAssignmentEscapeAliases),
 *       * reassignment of an existing alias identifier (also in
 *         collectAssignmentEscapeAliases — demotes a top-level-const
 *         alias to escape_scope when its identifier is ever on the LHS
 *         of an `=` assignment).
 *     Return-escape (returning a chrome alias out of a function) is
 *     covered by the function-scope case — the declaration site sets
 *     the tier.
 *   - undefined → HIGH (back-compat: legacy ApiUsage objects without
 *     derivedFrom were always direct chains).
 */
function tierForUsage(u: ApiUsage): ConfidenceLevel {
  switch (u.derivedFrom) {
    case 'cross_module':
    case 'escape_scope':
      return 'MEDIUM';
    case 'direct':
    case 'local_alias':
    case 'destructure':
    case undefined:
    default:
      return 'HIGH';
  }
}

/** Best (highest-confidence) tier across a list of usages. */
function bestUsageTier(usages: ApiUsage[]): ConfidenceLevel {
  let best: ConfidenceLevel = 'LOW';
  for (const u of usages) {
    const t = tierForUsage(u);
    if (t === 'HIGH') return 'HIGH';
    if (t === 'MEDIUM' && best === 'LOW') best = 'MEDIUM';
  }
  return best;
}

/**
 * regression coverage: decide whether a permission finding
 * should be tier-capped at MEDIUM because some of its evidence
 * originates in a partially-analyzed file. Returns `shouldCap: true`
 * with a rationale string when AT LEAST ONE evidence file is partially
 * analyzed with a non-`source_map_resolved` reason.
 *
 * Rationale :
 *   - source_map_resolved → findings already remapped to original
 *     source positions in the parser; we trust them as full-
 *     confidence. NOT capped.
 *   - source_map_missing / source_map_invalid / minified_no_source_map
 *     → findings carry minified positions and the file is bundle
 *     output we couldn't fully inspect. CAP at MEDIUM with a note
 *     pointing the user at the FIX path (enable source maps, fix
 *     build).
 */
function computePartialCap(
  report: ParserReport,
  evidence: ApiUsage[],
): { shouldCap: boolean; note: string } {
  const partialIndex = new Map<string, ParserReport['partiallyAnalyzedFiles'][number]>();
  for (const p of report.partiallyAnalyzedFiles) {
    if (p.reason !== 'source_map_resolved') partialIndex.set(p.path, p);
  }
  if (partialIndex.size === 0) return { shouldCap: false, note: '' };
  const hits = new Map<string, string>();
  for (const u of evidence) {
    const p = partialIndex.get(u.loc.file);
    if (p) hits.set(p.path, p.reason);
  }
  if (hits.size === 0) return { shouldCap: false, note: '' };
  const summary = [...hits.entries()].map(([path, reason]) => `${path} (${reason})`).join(', ');
  return {
    shouldCap: true,
    note: `Tier capped at MEDIUM: at least one evidence call site originates in a partially-analyzed file [${summary}]. The bundled / minified source could not be remapped to original positions, so the analyzer cannot fully verify the call shape.`,
  };
}
