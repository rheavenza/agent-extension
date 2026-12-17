/**
 * Pure helpers that help the agent find where its data lives in Splunk: a cross-index locator
 * built on tstats, and a diagnosis for searches that come back empty. No browser APIs here, so
 * everything can be tested on fixed inputs.
 */

/** A value that can be quoted safely inside SPL: no quotes, backslashes, pipes or whitespace. */
export function isSafeSplValue(v: string): boolean {
  return v.length > 0 && v.length <= 200 && !/[\s"'`\\|()[\]=]/.test(v);
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * The names Splunk may know a host by. A CI's hostname, FQDN and IP can each be the host field,
 * depending on the forwarder: web01, web01.corp.example.com and WEB01 should all be tried.
 * Returns exact values plus "short.*" patterns for FQDNs we were only given the short name of.
 */
export function hostVariants(hosts: string[], max = 12): string[] {
  const out: string[] = [];
  const add = (h: string) => {
    const v = h.trim().toLowerCase();
    if (v && isSafeSplValue(v) && !out.includes(v)) out.push(v);
  };
  for (const raw of hosts) {
    const h = raw.trim().replace(/^https?:\/\//i, '').replace(/[:/].*$/, '');
    if (!h) continue;
    add(h);
    if (IPV4.test(h)) continue;
    const short = h.split('.')[0];
    add(short);
    add(`${short}.*`);
  }
  return out.slice(0, max);
}

const q = (v: string) => `"${v}"`;

/** host="a" OR host="b.*" … for a tstats where clause. */
function hostClause(variants: string[]): string {
  return variants.map((v) => `host=${q(v)}`).join(' OR ');
}

/** TERM(x) OR TERM(y): tstats can match indexed tokens, so this finds IPs, IDs and error codes cheaply. */
function termClause(terms: string[]): string {
  return terms.map((t) => `TERM(${t})`).join(' OR ');
}

function indexClause(indexes: string[] | undefined): string {
  return indexes?.length ? `(${indexes.map((i) => `index=${q(i)}`).join(' OR ')})` : 'index=*';
}

export interface LocateQuery {
  hosts?: string[];
  terms?: string[];
  indexes?: string[];
  /** Match the hosts as tokens in the raw text instead of the host field (syslog relays, load balancers). */
  hostsAsTerms?: boolean;
}

/** Validate the locator's inputs and return the cleaned values, or throw with a fixable message. */
export function cleanLocateQuery(o: LocateQuery): Required<Omit<LocateQuery, 'hostsAsTerms'>> & { hostsAsTerms: boolean } {
  const bad = [...(o.terms ?? []), ...(o.indexes ?? [])].filter((v) => !isSafeSplValue(v.trim()));
  if (bad.length) {
    throw new Error(
      `These values can't be used as a single token: ${bad.map((b) => JSON.stringify(b)).join(', ')}. ` +
        'Pass single tokens without spaces, quotes or brackets (an IP, ID, error code or exception class).',
    );
  }
  const hosts = hostVariants(o.hosts ?? []);
  const terms = [...new Set((o.terms ?? []).map((t) => t.trim()))].slice(0, 10);
  if (!hosts.length && !terms.length) throw new Error('Give at least one host or term to locate.');
  return { hosts, terms, indexes: (o.indexes ?? []).map((i) => i.trim()), hostsAsTerms: !!o.hostsAsTerms };
}

/**
 * One tstats search over every index the user can read: which index, sourcetype and host hold
 * events for these hosts and terms in the window. Hosts and terms are ANDed when both are given.
 */
export function buildLocateSpl(o: ReturnType<typeof cleanLocateQuery>, limit = 50): string {
  const parts = [indexClause(o.indexes)];
  if (o.hosts.length) {
    // TERM() can't hold a wildcard, so the "short.*" patterns only apply to the host field.
    const exact = o.hosts.filter((h) => !h.includes('*'));
    parts.push(o.hostsAsTerms ? `(${termClause(exact)})` : `(${hostClause(o.hosts)})`);
  }
  if (o.terms.length) parts.push(`(${termClause(o.terms)})`);
  return (
    `| tstats count min(_time) as firstTime max(_time) as lastTime where ${parts.join(' ')} by index sourcetype host` +
    ` | sort - count | head ${limit}`
  );
}

export interface LocatedRow {
  index: string;
  sourcetype: string;
  host: string;
  count: number;
  firstTime: string | null;
  lastTime: string | null;
}

const iso = (v: unknown): string | null => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString().replace('.000Z', 'Z') : null;
};

/** Turn locator rows into a ranked list plus the base searches worth starting from. */
export function summarizeLocate(rows: Array<Record<string, unknown>>) {
  const located: LocatedRow[] = rows
    .map((r) => ({
      index: String(r.index ?? ''),
      sourcetype: String(r.sourcetype ?? ''),
      host: String(r.host ?? ''),
      count: Number(r.count ?? 0),
      firstTime: iso(r.firstTime),
      lastTime: iso(r.lastTime),
    }))
    .filter((r) => r.index && r.count > 0)
    .sort((a, b) => b.count - a.count);
  const byIndex = new Map<string, number>();
  for (const r of located) byIndex.set(r.index, (byIndex.get(r.index) ?? 0) + r.count);
  const suggested = located
    .slice(0, 5)
    .map((r) => `index=${q(r.index)} sourcetype=${q(r.sourcetype)} host=${q(r.host)}`);
  return {
    total: located.reduce((n, r) => n + r.count, 0),
    indexes: [...byIndex.entries()].sort((a, b) => b[1] - a[1]).map(([index, count]) => ({ index, count })),
    rows: located,
    suggested_base_searches: suggested,
  };
}

// ---------------------------------------------------------------------------------------------
// Empty-result diagnosis

export interface BaseScope {
  indexes: string[];
  sourcetypes: string[];
  hosts: string[];
}

const SCOPE_RE = /(^|[\s(])(NOT\s+)?(index|sourcetype|host)\s*(!?=)\s*("([^"]*)"|[^\s()|]+)/gi;

/**
 * The index, sourcetype and host filters of a raw-event search's base (before the first pipe).
 * Negated filters (NOT x=, x!=) are ignored. Returns null for searches that start with a
 * generating command (| tstats, | metadata, ...), which have no base search to check.
 */
export function parseBaseScope(spl: string): BaseScope | null {
  let s = spl.trim();
  if (s.startsWith('|')) return null;
  s = s.replace(/^search\s+/i, '');
  const base = s.split('|')[0];
  const scope: BaseScope = { indexes: [], sourcetypes: [], hosts: [] };
  for (const m of base.matchAll(SCOPE_RE)) {
    if (m[2] || m[4] === '!=') continue;
    const value = (m[6] ?? m[5]).trim();
    if (!isSafeSplValue(value.replace(/\*/g, 'x'))) continue;
    const key = m[3].toLowerCase();
    const list = key === 'index' ? scope.indexes : key === 'sourcetype' ? scope.sourcetypes : scope.hosts;
    if (!list.includes(value)) list.push(value);
  }
  return scope.indexes.length ? scope : null;
}

/** tstats over the base scope's indexes only, by sourcetype and host, so code can see which filter emptied it. */
export function buildScopeCheckSpl(scope: BaseScope, limit = 1000): string {
  return (
    `| tstats count max(_time) as lastTime where ${indexClause(scope.indexes)} by index sourcetype host` +
    ` | sort - count | head ${limit}`
  );
}

/** Splunk-style wildcard match, case-insensitive (Splunk matches host and sourcetype that way). */
export function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp(`^${pattern.toLowerCase().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return re.test(value.toLowerCase());
}

const anyMatch = (patterns: string[], v: string) => !patterns.length || patterns.some((p) => globMatch(p, v));

function top(rows: Array<{ key: string; count: number }>, n = 5): string[] {
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.key, (m.get(r.key) ?? 0) + r.count);
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, c]) => `${k} (${c})`);
}

export interface EmptyDiagnosis {
  verdict: 'no_index_data' | 'sourcetype_mismatch' | 'host_mismatch' | 'filters_exclude_all';
  explanation: string;
  counts: { index: number; sourcetype: number; host: number };
  /** Up to 5 values that do have data, with counts, to try next. */
  try_instead?: string[];
  approximate?: boolean;
}

/**
 * Work out which part of a search's scope had no data: the index itself, the sourcetype, the host,
 * or (when all three have events) the search terms and field filters.
 */
export function diagnoseEmpty(scope: BaseScope, rows: Array<Record<string, unknown>>, truncated = false): EmptyDiagnosis {
  const data = rows.map((r) => ({
    index: String(r.index ?? ''),
    sourcetype: String(r.sourcetype ?? ''),
    host: String(r.host ?? ''),
    count: Number(r.count ?? 0),
  }));
  const sum = (xs: typeof data) => xs.reduce((n, r) => n + r.count, 0);
  const inSt = data.filter((r) => anyMatch(scope.sourcetypes, r.sourcetype));
  const inHost = inSt.filter((r) => anyMatch(scope.hosts, r.host));
  const counts = { index: sum(data), sourcetype: sum(inSt), host: sum(inHost) };
  const approx = truncated ? { approximate: true } : {};
  const idx = scope.indexes.join(', ');

  if (!counts.index) {
    return {
      verdict: 'no_index_data',
      explanation: `Index ${idx} has no events in this time range, or you can't read it. Check the index name with splunk_locate (by host or term) or splunk_metadata, or widen the time range.`,
      counts,
      ...approx,
    };
  }
  if (scope.sourcetypes.length && !counts.sourcetype) {
    return {
      verdict: 'sourcetype_mismatch',
      explanation: `Index ${idx} has events, but none with sourcetype ${scope.sourcetypes.join(', ')}. Use one of the sourcetypes that do have data.`,
      counts,
      try_instead: top(data.map((r) => ({ key: r.sourcetype, count: r.count }))),
      ...approx,
    };
  }
  if (scope.hosts.length && !counts.host) {
    return {
      verdict: 'host_mismatch',
      explanation: `The index${scope.sourcetypes.length ? ' and sourcetype' : ''} have events, but not from host ${scope.hosts.join(', ')}. The host may be logged by another name (FQDN, short name, IP) or only appear in the text: try splunk_locate with the CI's hostname, FQDN and IP.`,
      counts,
      try_instead: top(inSt.map((r) => ({ key: r.host, count: r.count }))),
      ...approx,
    };
  }
  return {
    verdict: 'filters_exclude_all',
    explanation: `The scope has ${counts.host} events in this range, so your search terms or field filters exclude everything. Drop one term or filter at a time; field names and values may differ from what you expect (check them with splunk_field_summary on a search of the scope alone).`,
    counts,
    ...approx,
  };
}

/** A hint for raw-event searches that matched far more events than can be read. */
export function largeResultHint(o: { sid: string; eventCount: number; returned: number; transforming: boolean }): string | null {
  if (o.transforming || o.eventCount < 1000 || o.eventCount <= o.returned * 4) return null;
  return (
    `HINT: ${o.eventCount} events matched but only ${o.returned} rows were read. Don't page through them: ` +
    `call splunk_field_summary with sid ${o.sid} to see which hosts, sources and error codes dominate, ` +
    'use splunk_timeline to find the onset, or add stats/top to the search.'
  );
}

// ---------------------------------------------------------------------------------------------
// Sourcetype profile

/** Field names that usually carry the signal in an investigation. */
const KEY_FIELD = /(^|[_.])(level|log_?level|severity|status|status_?code|code|error|err|exception|message|msg|reason|user|uid|request_?id|trace_?id|span_?id|correlation_?id|txn|transaction_?id|session_?id|uri|url|path|action|result|component|logger|class|thread)$/i;

export function isKeyField(name: string): boolean {
  return KEY_FIELD.test(name);
}

export interface ProfileQuery {
  index: string;
  sourcetype: string;
  host?: string;
}

/** The raw-event search a profile samples: newest events of one index and sourcetype (and host). */
export function buildProfileSpl(o: ProfileQuery, sample = 1000): string {
  for (const v of [o.index, o.sourcetype, o.host].filter((x): x is string => x != null)) {
    if (!isSafeSplValue(v.replace(/\*/g, 'x'))) throw new Error(`${JSON.stringify(v)} is not a valid index, sourcetype or host name.`);
  }
  return `search index=${q(o.index)} sourcetype=${q(o.sourcetype)}${o.host ? ` host=${q(o.host)}` : ''} | head ${sample}`;
}
