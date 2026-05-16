import type {
  AnalysisNote,
  DeclaredString,
  DnrRuleSetSummary,
  HostScopeFinding,
  NetworkUrlLiteral,
  ParserReport,
} from '@chrome-review/types';

/**
 * Host-permission scope analysis.
 *
 * Observed-scope signals:
 *   - declared host_permissions (+ optional_host_permissions)
 *   - content_scripts[*].matches
 *   - declarativeNetRequest rule resources (parsed): anchored urlFilter
 *     hosts, requestDomains, initiatorDomains. Unanchored urlFilters or
 *     regexFilter are treated as "unknown breadth" and abort narrowing.
 *   - network URL literals from script code: fetch /
 *     XHR.open / WebSocket / EventSource / sendBeacon / importScripts.
 *     Literal hosts are added to observed scope. Template literals
 *     contribute their host when the static prefix contains scheme +
 *     host (e.g., `https://api.example.com/${path}` → api.example.com).
 *     Fully-dynamic URLs (variable, concatenation, template with no
 *     host in prefix like `https://${host}/x`) emit a LOW unresolved
 *     note in the parser's unresolved list and contribute nothing here
 *     — the host-scope rule echoes those LOW notes as caveats so the
 *     report tells the user a network call exists at that site.
 *   - whether "activeTab" + "scripting" are declared (legitimate reason
 *     for broad host_permissions without narrow content_script matches —
 *     down-weighted).
 *
 * executeScript-derived scope:
 *   chrome.scripting.executeScript / chrome.tabs.executeScript call
 *   sites are surfaced in ParserReport.executeScriptInjections. The
 *   parser marks each call with an optional `contributedHostPattern`
 *   when the target `tabId` was threaded through a surrounding
 *   `chrome.tabs.query({url: LITERAL})` callback (three shapes:
 *   callback, function-expression callback, and `.then()` on the
 *   Promise-returning query). When `contributedHostPattern` is
 *   present, host-scope contributes the pattern's host to observed
 *   scope (prefixed `exec:` in observedPatterns) AND emits an info
 *   caveat that names the threaded pattern. When absent — the usual
 *   case, where target.tabId is a runtime value the analyzer can't
 *   trace — host-scope falls back to the existing LOW caveat path
 *   (non-detection is surfaced, not silent). Cross-function flow is
 *   still out of scope; only the three same-callback shapes are
 *   recognized.
 *
 * Tier policy:
 *   - "fully_explained": observed scope (CS ∪ DNR ∪ network literals)
 *     covers every declared pattern → no finding.
 *   - "partially_broader_declared": observed scope covers some of the
 *     declared breadth (≥3 distinct observed hosts when declared is
 *     <all_urls>-broad) → LOW overbroad_host_permission. The broad
 *     declaration has substantial supporting evidence; some unexplained
 *     surface remains.
 *   - "strictly_broader_declared": observed scope covers little or none
 *     of the declared breadth (≤2 observed hosts vs an <all_urls>-style
 *     declaration) → MEDIUM overbroad_host_permission.
 *   - activeTab + scripting both declared → drop one tier (MEDIUM →
 *     LOW). The combination is the most common legitimate justification
 *     for broad host_permissions without observable evidence.
 *   - unparseableFiles > 0 → drop MEDIUM to LOW; injection surfaces in
 *     unparsed files may justify broader scope.
 *   - partiallyAnalyzedFiles with a non-`source_map_resolved` reason →
 *     drop MEDIUM to LOW. The
 *     bundle may contain hosts we cannot observe; the honest tier is
 *     LOW with a rationale that names the specific file(s) and the fix
 *     path (enable source maps). Parallel of the permission-diff
 *     partial-analysis cap.
 *   - DNR-broad / DNR-parse-issue / no-observable-scope short-circuits
 *     are preserved from initial analyzer work.
 */
export function runHostScopeRules(report: ParserReport): {
  findings: HostScopeFinding[];
  caveats: AnalysisNote[];
} {
  const findings: HostScopeFinding[] = [];
  const caveats: AnalysisNote[] = [];

  const mf = report.manifest;
  const declared: DeclaredString[] = [...mf.hostPermissions, ...mf.optionalHostPermissions];
  if (declared.length === 0) return { findings, caveats };

  const broadDecls = findBroadDeclarations(declared);
  if (broadDecls.length === 0) return { findings, caveats };

  // Regression coverage: each executeScript call site
  // either (a) contributes a URL pattern to observed scope — when the
  // parser detected a surrounding `chrome.tabs.query({url: LITERAL})`
  // callback that threads tabId into the target — OR (b) emits a LOW
  // caveat so the call is reported even though we couldn't narrow
  // anything. Contribution fires only when the pattern is a literal
  // we can statically prove; anything else is the honest non-detection
  // caveat path. Host pattern contributions are collected here and
  // folded into the observed-scope evidence below via `execScopeHosts`.
  const execScopeHosts: string[] = [];
  for (const inj of report.executeScriptInjections ?? []) {
    if (inj.contributedHostPattern) {
      execScopeHosts.push(inj.contributedHostPattern);
      caveats.push({
        level: 'info',
        message: `${inj.origin === 'tabs-legacy' ? 'chrome.tabs.executeScript' : 'chrome.scripting.executeScript'} call site at ${inj.site.file}${inj.site.line ? `:${inj.site.line}` : ''}: tabId threaded from surrounding chrome.tabs.query({url: "${inj.contributedHostPattern}"}) — contributing pattern to observed scope.`,
        loc: inj.site,
      });
      continue;
    }
    // regression coverage: target is { resolved: true, ... } |
    // { resolved: false, reason: '...' }; origin is 'scripting' |
    // 'tabs-legacy' (kebab-case); call site is `inj.site`.
    const targetDesc = inj.target.resolved
      ? `target=${JSON.stringify(inj.target)}`
      : `target.resolved=false (reason: ${inj.target.reason})`;
    caveats.push({
      level: 'info',
      message: `${inj.origin === 'tabs-legacy' ? 'chrome.tabs.executeScript' : 'chrome.scripting.executeScript'} call site (${targetDesc}); analyzer cannot statically infer the injection URL pattern, so this call cannot be used to justify host_permissions narrowing — review manually.`,
      loc: inj.site,
    });
  }

  // regression coverage: echo each dynamic-network-URL note from the
  // parser's unresolved list as a caveat, so the host-scope report
  // surfaces them inline. Same honesty principle: these sites can't
  // contribute to observed scope but the user should know they exist.
  for (const u of report.unresolved ?? []) {
    if (u.reason === 'dynamic_network_url_non_literal') {
      caveats.push({ level: 'info', message: u.message ?? 'dynamic network URL', loc: u.from });
    }
  }

  // Observed scope from content_scripts.matches.
  const csObserved: string[] = [];
  for (const cs of mf.contentScripts) {
    for (const m of cs.matches) csObserved.push(m);
  }

  // Observed scope from DNR rule resources, plus a breadth signal.
  const dnrSummaries = report.dnrRuleSets ?? [];
  const dnr = interpretDnrSummaries(dnrSummaries);
  const dnrHosts = dnr.hosts;
  const dnrIsBroad = dnr.isBroad;
  const dnrHasParseIssue = dnr.hasParseIssue;

  // observed scope from network URL literals in script code.
  const netHosts = extractHostsFromNetworkLiterals(report.networkUrlLiterals ?? []);

  // regression coverage: observed scope from executeScript
  // callbacks whose tabId was threaded from chrome.tabs.query({url: LIT}).
  const execHosts: string[] = [];
  for (const pat of execScopeHosts) {
    const h = extractHostFromUrlPattern(pat);
    if (h) execHosts.push(h);
  }

  const hasAnyObservable =
    csObserved.length > 0 ||
    dnrHosts.length > 0 ||
    dnrSummaries.length > 0 ||
    netHosts.length > 0 ||
    execHosts.length > 0;

  if (!hasAnyObservable) {
    caveats.push({
      level: 'info',
      message: `Broad host_permissions declared (${summarize(broadDecls)}), but no content_scripts are present. Cannot narrow scope statically; review whether the broad scope is necessary for fetch/XHR/declarativeNetRequest usage.`,
      loc: broadDecls[0]?.loc,
    });
    return { findings, caveats };
  }

  // If DNR rule files were referenced but some couldn't be parsed, we can't
  // claim breadth either way from DNR. Stay conservative.
  if (dnrSummaries.length > 0 && dnrHasParseIssue) {
    const bad = dnrSummaries.filter((s) => s.status !== 'parsed');
    const parsedCount = dnrSummaries.length - bad.length;
    const byStatus: Record<string, string[]> = {};
    for (const s of bad) (byStatus[s.status] ??= []).push(`"${s.path}"`);
    const reasonParts = Object.entries(byStatus).map(
      ([status, paths]) =>
        `${paths.length} ${status} (${paths.slice(0, 3).join(', ')}${paths.length > 3 ? `, …and ${paths.length - 3} more` : ''})`,
    );
    caveats.push({
      level: 'warn',
      message: `DNR rule resource(s) could not be fully parsed (${parsedCount}/${dnrSummaries.length} parsed successfully); host-scope narrowing from DNR is not attempted. ${reasonParts.join('; ')}.`,
      loc: broadDecls[0]?.loc,
    });
    return { findings, caveats };
  }

  // If DNR observed scope is itself broad (unanchored urlFilter, regexFilter,
  // or no urlFilter / domain constraints), the declared breadth is consistent
  // with DNR intent — don't emit a finding.
  if (dnrSummaries.length > 0 && dnrIsBroad) {
    caveats.push({
      level: 'info',
      message: `Broad host_permissions declared (${summarize(broadDecls)}); declarativeNetRequest rules target broad or unanchored patterns (${dnr.broadReason}), consistent with the declared scope.`,
      loc: broadDecls[0]?.loc,
    });
    return { findings, caveats };
  }

  // If content_scripts include a broad pattern, there's nothing to narrow.
  if (csObserved.some(isBroadPattern)) return { findings, caveats };

  // Every content_scripts pattern must be narrow (mixing broad + narrow CS
  // is unusual and we don't try to reason about it here).
  const narrowCs = csObserved.filter(isNarrowPattern);
  if (narrowCs.length !== csObserved.length) return { findings, caveats };

  // Union observed scope. For DNR hosts and network literal hosts we
  // build URL-pattern-like strings so the observed list is readable.
  const observedFromDnr = dnrHosts.map((h) => `dnr:${h}`);
  const observedFromNet = netHosts.map((h) => `net:${h}`);
  const observedFromExec = execHosts.map((h) => `exec:${h}`);
  const narrowObserved = [...narrowCs, ...observedFromDnr, ...observedFromNet, ...observedFromExec];

  // No observable narrowable evidence at all (CS empty, DNR empty,
  // network empty, exec empty). The earlier `hasAnyObservable` check is
  // conservative; here we re-check after filtering.
  if (narrowObserved.length === 0) {
    caveats.push({
      level: 'info',
      message: `Broad host_permissions declared (${summarize(broadDecls)}), but neither content_scripts, DNR rules, network URL literals, nor executeScript-derived hosts contribute a narrowable host set. Review manually.`,
      loc: broadDecls[0]?.loc,
    });
    return { findings, caveats };
  }

  // Tier rule. Count distinct narrow signals (excluding the
  // CS narrow patterns themselves, since CS narrow + broad declared is
  // already always a finding — we want to know how much SCRIPT-derived
  // evidence exists for the broad declaration).
  const distinctEvidenceHosts = new Set<string>();
  for (const h of dnrHosts) distinctEvidenceHosts.add(h.toLowerCase());
  for (const h of netHosts) distinctEvidenceHosts.add(h.toLowerCase());
  for (const h of execHosts) distinctEvidenceHosts.add(h.toLowerCase());
  for (const m of narrowCs) {
    const h = extractHostFromUrlPattern(m);
    if (h) distinctEvidenceHosts.add(h.toLowerCase());
  }
  const numEvidenceHosts = distinctEvidenceHosts.size;

  const declaredPermNames = new Set(mf.permissions.map((p) => p.value));
  const hasActiveTab = declaredPermNames.has('activeTab');
  const hasScripting = declaredPermNames.has('scripting');

  // Base tier:
  //   ≥ 3 distinct observed hosts + broad declared → partially_broader → LOW
  //   ≤ 2 distinct observed hosts + broad declared → strictly_broader → MEDIUM
  // Then activeTab+scripting drops one tier (MEDIUM→LOW). LOW-already
  // findings under activeTab+scripting are suppressed entirely (the
  // observed evidence + activeTab/scripting fully justifies the breadth).
  const breadthRule: 'strictly_broader_declared' | 'partially_broader_declared' =
    numEvidenceHosts >= 3 ? 'partially_broader_declared' : 'strictly_broader_declared';

  let confidence: HostScopeFinding['confidence'] =
    breadthRule === 'partially_broader_declared' ? 'LOW' : 'MEDIUM';

  let justificationNote = '';
  if (hasActiveTab && hasScripting) {
    if (confidence === 'MEDIUM') {
      confidence = 'LOW';
      justificationNote =
        ' Extension declares both activeTab and scripting, which commonly justifies broad host_permissions for on-demand injection into arbitrary tabs.';
    } else {
      // Already LOW (partially_broader) AND activeTab+scripting →
      // suppress: the broad declaration has substantial evidence AND the
      // standard MV3 broad-scope justification is in play.
      caveats.push({
        level: 'info',
        message: `Broad host_permissions declared (${summarize(broadDecls)}); ${numEvidenceHosts} distinct observed hosts plus declared activeTab+scripting fully justify the broad declaration. No finding emitted.`,
        loc: broadDecls[0]?.loc,
      });
      return { findings, caveats };
    }
  }
  if (report.unparseableFiles.length > 0) {
    justificationNote +=
      ' Some files could not be parsed; injection surfaces in those files may justify broader scope than observed scope alone suggests.';
    if (confidence === 'MEDIUM') confidence = 'LOW';
  }
  // regression coverage: mirror the permission-diff
  // partial-analysis cap in host-scope. If any file is in
  // partiallyAnalyzedFiles with a non-`source_map_resolved` reason, the
  // observed scope may be incomplete — there could be executeScript,
  // network-URL, or DOM surfaces inside the bundle we couldn't see.
  // Down-weight MEDIUM to LOW and cite the specific file + reason.
  // source_map_resolved files were already remapped in the parser, so
  // the observed-scope signals from them are trusted at full confidence
  // and this cap does not apply.
  const partialCapHosts = computeHostScopePartialCap(report);
  if (partialCapHosts.shouldCap) {
    justificationNote += ` ${partialCapHosts.note}`;
    if (confidence === 'MEDIUM') confidence = 'LOW';
  }

  const declaredSummary = summarize(broadDecls);
  const sources: string[] = [];
  if (narrowCs.length > 0) sources.push(`content_scripts: ${summarizeObserved(narrowCs)}`);
  if (dnrHosts.length > 0) sources.push(`DNR rules: ${summarizeObserved(dnrHosts)}`);
  if (netHosts.length > 0) sources.push(`network URL literals: ${summarizeObserved(netHosts)}`);
  if (execHosts.length > 0)
    sources.push(`executeScript-derived hosts: ${summarizeObserved(execHosts)}`);

  const ruleLabel =
    breadthRule === 'partially_broader_declared'
      ? `partially explained (${numEvidenceHosts} distinct observed hosts, but declared scope is broader)`
      : `strictly broader than observed (${numEvidenceHosts} distinct observed host${numEvidenceHosts === 1 ? '' : 's'})`;

  const explanation =
    `host_permissions declare ${declaredSummary}; observed scope is ${ruleLabel}. ` +
    `Observed sources: ${sources.join('; ')}. ` +
    `If the extension does not perform broader injection or network access that the analyzer cannot see, ` +
    `consider narrowing host_permissions.` +
    justificationNote;

  findings.push({
    kind: 'overbroad_host_permission',
    confidence,
    declaredPatterns: broadDecls,
    observedPatterns: narrowObserved,
    declaredAt: broadDecls[0]?.loc,
    explanation: explanation.trim(),
  });

  return { findings, caveats };
}

/**
 * Pull a host out of every NetworkUrlLiteral that has one. Templates
 * with a literal prefix contribute when the prefix contains the host.
 */
function extractHostsFromNetworkLiterals(literals: NetworkUrlLiteral[]): string[] {
  const hosts = new Set<string>();
  for (const lit of literals) {
    const candidate = lit.url ?? lit.urlPrefix;
    if (!candidate) continue;
    const m = /^[a-z]+:\/\/([^/?#]+)/i.exec(candidate);
    if (m) {
      const host = m[1]?.toLowerCase();
      if (host) hosts.add(host);
    }
  }
  return [...hosts];
}

/** Pull a host out of a Chrome match-pattern URL like 'https://example.com/*'. */
function extractHostFromUrlPattern(p: string): string | null {
  const m = /^[^:]+:\/\/([^/]+)(\/.*)?$/.exec(p);
  if (!m) return null;
  const host = m[1] ?? '';
  if (host === '*' || host === '') return null;
  return host;
}

/**
 * Summarize DNR rule sets. A rule set is "broad" if ANY rule uses a signal
 * that cannot be narrowed to a host (regexFilter, unanchored urlFilter, or
 * no host-like constraint at all). In that case the DNR scope is effectively
 * any-host and we must not claim narrowness.
 *
 * If every rule has an anchored host signal, `hosts` is a superset of the
 * hosts the rules actually match; we can use it as observed scope.
 */
function interpretDnrSummaries(summaries: DnrRuleSetSummary[]): {
  hosts: string[];
  isBroad: boolean;
  broadReason: string;
  hasParseIssue: boolean;
} {
  if (summaries.length === 0) {
    return { hosts: [], isBroad: false, broadReason: '', hasParseIssue: false };
  }

  const hasParseIssue = summaries.some((s) => s.status !== 'parsed');
  const hosts = new Set<string>();
  let hasUnanchoredUrlFilter = false;
  let hasRegexFilter = false;
  let hasRuleWithoutHostSignal = false;

  for (const s of summaries) {
    if (s.status !== 'parsed') continue;
    if (s.regexFilterCount > 0) hasRegexFilter = true;
    for (const d of s.requestDomains) hosts.add(d.toLowerCase());
    for (const d of s.initiatorDomains) hosts.add(d.toLowerCase());

    for (const uf of s.urlFilters) {
      const h = extractHostFromUrlFilter(uf);
      if (h) hosts.add(h);
      else hasUnanchoredUrlFilter = true;
    }

    // A rule with zero condition signals (no urlFilter, no regexFilter, no
    // request/initiator domains) matches every request. Detect by signal
    // count vs rule count for this file.
    const signals =
      s.urlFilters.length +
      s.requestDomains.length +
      s.initiatorDomains.length +
      s.regexFilterCount;
    if (signals < s.ruleCount) hasRuleWithoutHostSignal = true;
  }

  const reasons: string[] = [];
  if (hasRegexFilter) reasons.push('regexFilter used');
  if (hasUnanchoredUrlFilter) reasons.push('unanchored urlFilter');
  if (hasRuleWithoutHostSignal) reasons.push('rules without host-anchored constraints');

  const isBroad = hasRegexFilter || hasUnanchoredUrlFilter || hasRuleWithoutHostSignal;

  return {
    hosts: [...hosts].sort(),
    isBroad,
    broadReason: reasons.join(', '),
    hasParseIssue,
  };
}

/**
 * Extract a host from a DNR urlFilter, if one is unambiguously expressed.
 * Syntax ref: https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest#property-RuleCondition-urlFilter
 *
 *   ||example.com^     → example.com (domain anchor)
 *   |https://foo.com/* → foo.com (URL left-anchor)
 *   https://foo.com/*  → foo.com (substring starting with scheme + host)
 *   *.jpg              → null (no host signal)
 *   foo                → null (substring only, host ambiguous)
 */
function extractHostFromUrlFilter(uf: string): string | null {
  if (uf.startsWith('||')) {
    const rest = uf.slice(2);
    const end = rest.search(/[\^/?#*]/);
    const host = (end === -1 ? rest : rest.slice(0, end)).toLowerCase();
    return isHostLike(host) ? host : null;
  }
  if (uf.startsWith('|')) {
    const rest = uf.slice(1);
    const m = /^[a-z]+:\/\/([^/?#*]+)/i.exec(rest);
    if (m) return (m[1] as string).toLowerCase();
    return null;
  }
  const m = /^[a-z]+:\/\/([^/?#*]+)/i.exec(uf);
  if (m) return (m[1] as string).toLowerCase();
  return null;
}

function isHostLike(s: string): boolean {
  // Require at least one dot, no whitespace, no path/query/fragment leftovers.
  return s.length > 0 && s.includes('.') && !/\s/.test(s);
}

// ---- pattern predicates ----

function isAllUrls(p: string): boolean {
  return p === '<all_urls>';
}

function isGlobalSchemeHost(p: string): boolean {
  // "*://*/*" or "*://*/"
  return /^\*:\/\/\*\/.*$/.test(p);
}

function isHttpOrHttpsAll(p: string): boolean {
  return p === 'http://*/*' || p === 'https://*/*';
}

/** A pattern that, on its own, covers essentially everything. */
function isBroadPattern(p: string): boolean {
  return isAllUrls(p) || isGlobalSchemeHost(p);
}

/** Narrow: scheme://specific-or-subdomain-host/path (host cannot be just "*"). */
function isNarrowPattern(p: string): boolean {
  if (isBroadPattern(p)) return false;
  if (isHttpOrHttpsAll(p)) return false;
  const m = /^[^:]+:\/\/([^/]+)(\/.*)?$/.exec(p);
  if (!m) return false;
  const host = m[1] ?? '';
  if (host === '*') return false;
  return true;
}

/**
 * Find the declarations that make the declared set effectively broad. This
 * returns the actual DeclaredString entries (with source locations) that
 * contributed to the breadth, so we can cite them in the finding.
 */
function findBroadDeclarations(declared: DeclaredString[]): DeclaredString[] {
  const broads = declared.filter((d) => isBroadPattern(d.value));
  if (broads.length > 0) return broads;

  // http://*/* + https://*/* in combination → broad
  const http = declared.find((d) => d.value === 'http://*/*');
  const https = declared.find((d) => d.value === 'https://*/*');
  if (http && https) return [http, https];

  return [];
}

function summarize(declared: DeclaredString[]): string {
  return declared.map((d) => `"${d.value}"`).join(', ');
}

function summarizeObserved(observed: string[]): string {
  if (observed.length <= 3) return observed.map((p) => `"${p}"`).join(', ');
  return (
    observed
      .slice(0, 3)
      .map((p) => `"${p}"`)
      .join(', ') + `, …(${observed.length - 3} more)`
  );
}

/**
 * regression coverage: parallel of permission-diff.ts
 * `computePartialCap`. Returns `shouldCap: true` with a rationale string
 * when at least one file is in `partiallyAnalyzedFiles` with a non-
 * `source_map_resolved` reason.
 *
 * Unlike permission-diff, host-scope findings cap MEDIUM→LOW (no HIGH
 * tier exists for `overbroad_host_permission`). The rationale: a broad
 * declaration may be justified by observed signals inside a bundle we
 * couldn't fully inspect — the right honest tier is LOW, not MEDIUM.
 */
function computeHostScopePartialCap(report: ParserReport): {
  shouldCap: boolean;
  note: string;
} {
  const partial = report.partiallyAnalyzedFiles.filter((p) => p.reason !== 'source_map_resolved');
  if (partial.length === 0) return { shouldCap: false, note: '' };
  const summary = partial
    .slice(0, 3)
    .map((p) => `${p.path} (${p.reason})`)
    .join(', ');
  const more = partial.length > 3 ? `, …and ${partial.length - 3} more` : '';
  return {
    shouldCap: true,
    note: `Tier down-weighted: ${partial.length} partially-analyzed file${partial.length === 1 ? '' : 's'} may contain unobservable host-scope surfaces (fetch, XHR, executeScript) that would justify the broad declaration [${summary}${more}]. Enable source maps in the build to let the analyzer inspect these files.`,
  };
}
