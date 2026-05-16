import type {
  AnalyzerReport,
  HostScopeFinding,
  PermissionFinding,
  RemoteCodeFinding,
  SourceLocation,
} from '@chrome-review/types';

const BAR = '─'.repeat(72);

export function formatReport(report: AnalyzerReport): string {
  const out: string[] = [];
  const mf = report.parser.manifest;

  out.push('chrome-review — static analysis report');
  out.push(BAR);
  out.push(
    `Extension:       ${mf.name ?? '(unnamed)'} ${mf.version ? `v${mf.version}` : ''}`.trim(),
  );
  out.push(
    `Manifest:        ${mf.manifestPath} (manifest_version: ${mf.manifestVersion ?? 'missing'})`,
  );
  out.push(`Scanned files:   ${report.parser.scannedFiles.length}`);
  out.push(`Unparseable:     ${report.parser.unparseableFiles.length}`);
  out.push(`Entry points:    ${report.parser.entryPoints.length}`);
  out.push('');

  out.push('Permissions');
  out.push(BAR);
  if (report.rules.permissionFindings.length === 0) {
    out.push('(no declared permissions and no API usage requiring permissions detected)');
  } else {
    for (const f of report.rules.permissionFindings) {
      out.push(formatPermissionFinding(f));
      out.push('');
    }
  }

  out.push('Host permission scope');
  out.push(BAR);
  if (report.rules.hostScopeFindings.length === 0) {
    out.push(
      'No overbroad host_permissions detected relative to observed scope (content_scripts + DNR rules).',
    );
  } else {
    for (const f of report.rules.hostScopeFindings) {
      out.push(formatHostScopeFinding(f));
      out.push('');
    }
  }

  out.push('Remote-hosted code checks');
  out.push(BAR);
  if (report.rules.remoteCodeFindings.length === 0) {
    out.push('No remote-hosted-code patterns detected by the current ruleset.');
    out.push('Note: this is a partial check — bundled/minified files can hide dynamic loading.');
  } else {
    for (const f of report.rules.remoteCodeFindings) {
      out.push(formatRemoteFinding(f));
      out.push('');
    }
  }

  if (report.parser.unresolved.length > 0) {
    out.push('Uncertainties (surfaced, not ignored)');
    out.push(BAR);
    const grouped = groupByReason(report.parser.unresolved);
    for (const [reason, items] of grouped) {
      out.push(`[${reason}] (${items.length})`);
      for (const it of items.slice(0, 10)) {
        const where = locStr(it.from);
        const spec = it.specifier ? ` → ${truncate(it.specifier, 120)}` : '';
        const msg = it.message ? `  ${truncate(it.message, 160)}` : '';
        out.push(`  - ${where}${spec}`);
        if (msg.trim()) out.push(`    ${msg.trim()}`);
      }
      if (items.length > 10) out.push(`  …and ${items.length - 10} more`);
      out.push('');
    }
  }

  if (report.rules.caveats.length > 0 || report.parser.notes.length > 0) {
    out.push('Caveats');
    out.push(BAR);
    for (const c of report.parser.notes) {
      out.push(`  [${c.level.toUpperCase()}] ${c.message}${c.loc ? `  (${locStr(c.loc)})` : ''}`);
    }
    for (const c of report.rules.caveats) {
      out.push(`  [${c.level.toUpperCase()}] ${c.message}${c.loc ? `  (${locStr(c.loc)})` : ''}`);
    }
    out.push('');
  }

  out.push('Done. This tool is static-analysis only and never executes extension code.');
  return out.join('\n');
}

function formatPermissionFinding(f: PermissionFinding): string {
  const declared = f.declaredAt ? locStr(f.declaredAt) : '(not declared)';
  const statusLabel = statusToLabel(f);
  const lines: string[] = [];
  lines.push(`Permission: "${f.permission}"`);
  lines.push(`  Declared in: ${declared}`);
  lines.push(`  Status:      ${statusLabel} — ${f.confidence} CONFIDENCE`);
  if (f.evidence.length > 0) {
    lines.push(`  Evidence:`);
    for (const e of f.evidence.slice(0, 6)) {
      const snip = e.snippet && e.snippet !== e.api ? `   ${truncate(e.snippet, 80)}` : '';
      lines.push(`    - ${locStr(e.loc)}  ${e.api}${snip}`);
    }
    if (f.evidence.length > 6) {
      lines.push(`    …and ${f.evidence.length - 6} more`);
    }
  } else {
    lines.push(`  Evidence:    (none)`);
  }
  if (f.note) lines.push(`  Note:        ${f.note}`);
  return lines.join('\n');
}

function statusToLabel(f: PermissionFinding): string {
  switch (f.status) {
    case 'declared_and_used':
      return 'used';
    case 'declared_no_evidence':
      return 'declared, no evidence found';
    case 'declared_manifest_wired':
      return 'declared, manifest-wired evidence';
    case 'undeclared_but_used':
      return 'USED BUT NOT DECLARED';
    case 'declared_unknown_family':
      return 'declared, family outside current supported set';
  }
}

function formatHostScopeFinding(f: HostScopeFinding): string {
  const lines: string[] = [];
  lines.push(`[${f.confidence}] ${f.kind}`);
  const declared = f.declaredPatterns.map((d) => `"${d.value}"`).join(', ');
  const declaredLoc = f.declaredAt ? `  (${locStr(f.declaredAt)})` : '';
  lines.push(`  Declared:    ${declared}${declaredLoc}`);
  const observed = f.observedPatterns
    .slice(0, 6)
    .map((p) => `"${p}"`)
    .join(', ');
  const more = f.observedPatterns.length > 6 ? `, …(+${f.observedPatterns.length - 6})` : '';
  lines.push(`  Observed:    ${observed}${more}`);
  lines.push(`  Explanation: ${f.explanation}`);
  return lines.join('\n');
}

function formatRemoteFinding(f: RemoteCodeFinding): string {
  const lines: string[] = [];
  lines.push(`[${f.confidence}] ${f.kind}`);
  lines.push(`  Location:    ${locStr(f.loc)}`);
  lines.push(`  Explanation: ${f.explanation}`);
  if (f.snippet) lines.push(`  Snippet:     ${truncate(f.snippet, 160)}`);
  return lines.join('\n');
}

function groupByReason<T extends { reason: string }>(items: T[]): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const it of items) {
    const list = m.get(it.reason) ?? [];
    list.push(it);
    m.set(it.reason, list);
  }
  return m;
}

function locStr(loc: SourceLocation): string {
  if (loc.line) return `${loc.file}:${loc.line}`;
  return loc.file;
}

function truncate(s: string, n: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length <= n ? flat : `${flat.slice(0, n)}…`;
}
