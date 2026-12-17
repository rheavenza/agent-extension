/** Commands that write, send data out, or run arbitrary code. These need user approval. */
export const RISKY_SPL_COMMANDS = new Set([
  'delete',
  'collect',
  'mcollect',
  'meventcollect',
  'tscollect',
  'outputlookup',
  'outputcsv',
  'outputtext',
  'sendemail',
  'sendalert',
  'script',
  'run',
  'map',
  'rest',
  'dbxoutput',
  'dbxquery',
  'sendtelemetry',
  'runshellscript',
  // Runs a saved search whose SPL is stored server-side and can contain any of the commands above.
  'savedsearch',
]);

/** Split SPL on pipes and subsearch brackets, ignoring anything inside quotes. */
function segments(spl: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < spl.length; i++) {
    const c = spl[i];
    if (quote) {
      cur += c;
      if (c === '\\' && i + 1 < spl.length) cur += spl[++i];
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      cur += c;
    } else if (c === '|' || c === '[' || c === ']') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

/** The command names used in an SPL string, lowercased. The first segment is an implicit `search`. */
export function splCommands(spl: string): string[] {
  return segments(spl)
    .map((s) => /^\s*([a-zA-Z_][\w]*)/.exec(s)?.[1]?.toLowerCase())
    .filter((c): c is string => !!c);
}

export function riskySplCommands(spl: string): string[] {
  return [...new Set(splCommands(spl).filter((c) => RISKY_SPL_COMMANDS.has(c)))];
}

/**
 * Search macros used in the SPL, e.g. `my_macro` or `my_macro(a, b)` → "my_macro" / "my_macro(2)".
 * Macros expand server-side into arbitrary SPL (including outputlookup, collect, ...), and the
 * command scan above can't see inside them. Backticks are matched anywhere, even inside quotes,
 * so this errs toward asking.
 */
export function splMacros(spl: string): string[] {
  const out = new Set<string>();
  for (const m of spl.matchAll(/`\s*([A-Za-z0-9_][\w:.\-]*)\s*(\(([^`]*)\))?\s*`/g)) {
    const name = m[1].toLowerCase();
    if (m[2] == null) out.add(name);
    else {
      const args = m[3].trim();
      out.add(`${name}(${args ? args.split(',').length : 0})`);
    }
  }
  return [...out];
}

const macroBase = (m: string) => m.replace(/\(\d+\)$/, '').toLowerCase();

/**
 * Why a search needs user approval, or [] if it doesn't.
 * `trustedMacros` entries match by name, with or without the arity: "cim_auth_indexes", "my_macro(2)".
 */
export function splApprovalReasons(spl: string, trustedMacros: string[] = []): string[] {
  const reasons: string[] = [];
  const risky = riskySplCommands(spl);
  if (risky.length) reasons.push(`SPL uses write/exec commands: ${risky.join(', ')}`);
  const trusted = new Set(trustedMacros.map((t) => t.trim().toLowerCase()).filter(Boolean));
  const untrusted = splMacros(spl).filter((m) => !trusted.has(m) && !trusted.has(macroBase(m)));
  if (untrusted.length) {
    reasons.push(
      `SPL uses macros that expand server-side and can't be checked: ${untrusted.map((m) => `\`${m}\``).join(', ')} (add trusted macros in Settings)`,
    );
  }
  return reasons;
}

/** The REST API needs a leading `search` unless the query starts with a generating command. */
export function normalizeSpl(spl: string): string {
  const s = spl.trim();
  if (s.startsWith('|')) return s;
  if (/^search\b/i.test(s)) return s;
  return `search ${s}`;
}

/**
 * Accepts Splunk time modifiers (-24h, @d, now, epoch) and turns absolute timestamps
 * (ISO 8601, or "YYYY-MM-DD HH:MM:SS", which is treated as UTC like ServiceNow raw values) into epoch seconds.
 */
export function normalizeSplunkTime(t: string | undefined): string | undefined {
  if (t == null) return undefined;
  const s = t.trim();
  if (!s) return undefined;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    let iso = s.replace(' ', 'T');
    if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(iso)) iso += 'Z';
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms)) return String(Math.floor(ms / 1000));
  }
  return s;
}

/**
 * Find the Splunk Web root (optional root_endpoint prefix + locale) and app from a tab URL.
 * e.g. https://splunk:8000/en-US/app/search/search → { base: "/en-US", app: "search" }
 */
export function parseSplunkUrl(rawUrl: string): { origin: string; base: string; app: string | null } | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const parts = url.pathname.split('/').filter(Boolean);
  const idx = parts.findIndex((p) => /^[a-z]{2}-[A-Z]{2}$/.test(p));
  const baseParts = idx >= 0 ? parts.slice(0, idx + 1) : ['en-US'];
  const rest = idx >= 0 ? parts.slice(idx + 1) : parts;
  const app = rest[0] === 'app' && rest[1] ? rest[1] : null;
  return { origin: url.origin, base: '/' + baseParts.join('/'), app };
}

const DROP_FIELDS = new Set([
  '_bkt',
  '_cd',
  '_si',
  '_serial',
  '_indextime',
  '_sourcetype',
  '_eventtype_color',
  '_kv',
  '_confstr',
  'punct',
  'linecount',
  'splunk_server',
  'splunk_server_group',
  'timestartpos',
  'timeendpos',
  'eventtype',
  'tag::eventtype',
]);

/** Trim Splunk result rows: drop internal fields and cap long values and multivalue lists. */
export function compactResults(
  rows: Array<Record<string, unknown>>,
  maxRows: number,
  maxFieldChars = 1500,
): Array<Record<string, string | string[]>> {
  return rows.slice(0, maxRows).map((row) => {
    const out: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(row)) {
      if (DROP_FIELDS.has(k) || k.startsWith('date_')) continue;
      if (k.startsWith('_') && k !== '_time' && k !== '_raw') continue;
      const cap = (s: string) => (s.length > maxFieldChars ? s.slice(0, maxFieldChars) + ' …[truncated]' : s);
      if (Array.isArray(v)) {
        const vals = v.slice(0, 20).map((x) => cap(String(x)));
        if (v.length > 20) vals.push(`…(+${v.length - 20} more)`);
        out[k] = vals;
      } else if (v != null && v !== '') out[k] = cap(String(v));
    }
    return out;
  });
}

/** Upper bound for the rows of one Splunk tool result, in characters of JSON (about 10k tokens). */
export const RESULT_CHAR_BUDGET = 40_000;

/**
 * Keep whole rows, in order, until the JSON size budget is used up. A per-field cap alone still
 * lets 50 rows of long _raw events reach ~100k characters in one call.
 */
export function fitRowsToBudget<T>(rows: T[], maxChars = RESULT_CHAR_BUDGET): { rows: T[]; droppedForSize: number } {
  let used = 2;
  let n = 0;
  for (const row of rows) {
    const size = JSON.stringify(row).length + 1;
    if (used + size > maxChars && n > 0) break;
    used += size;
    n++;
  }
  return { rows: rows.slice(0, n), droppedForSize: rows.length - n };
}

/** Character budget for result rows that carry raw events (_raw): about 4.5k tokens. */
export const RAW_EVENT_CHAR_BUDGET = 16_000;
/** Character budget for table rows (stats, table, tstats): about 7k tokens. */
export const TABLE_CHAR_BUDGET = 24_000;

/** Fields kept next to _raw even when their value is in the event text. */
const KEEP_WITH_RAW = new Set(['_time', '_raw', 'host', 'source', 'sourcetype', 'index']);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a field's value can be read straight from the event text. Values of 4+ characters must
 * appear verbatim; shorter ones only next to their key (key=value, "key":value), so a field like
 * retry=0 is not dropped just because some "0" appears in the event.
 */
function valueInRaw(raw: string, key: string, value: string): boolean {
  if (!value) return true;
  if (value.length >= 4) return raw.includes(value);
  const leaf = escapeRe(key.split('.').pop() ?? key);
  return new RegExp(`(^|[^\\w])"?${leaf}"?\\s*[=:]\\s*"?${escapeRe(value)}(?![\\w])`).test(raw);
}

/**
 * For raw events, drops extracted fields whose value is already in _raw: Splunk sends every
 * extracted field next to the event line, which roughly doubles each row. Time, host, source,
 * sourcetype and index are always kept, and so are the fields in `keep` (ones asked for by name).
 * Returns the names of the fields left out, so the model knows they exist.
 */
export function slimRawRows<T extends Record<string, string | string[]>>(
  rows: T[],
  keep: string[] = [],
): { rows: T[]; fieldsInRaw: string[] } {
  const keepSet = new Set([...KEEP_WITH_RAW, ...keep]);
  const dropped = new Set<string>();
  const out = rows.map((row) => {
    const raw = row._raw;
    if (typeof raw !== 'string') return row;
    const slim: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(row)) {
      const inRaw = !keepSet.has(k) && (Array.isArray(v) ? v.every((x) => valueInRaw(raw, k, x)) : valueInRaw(raw, k, v));
      if (inRaw) dropped.add(k);
      else slim[k] = v;
    }
    return slim as T;
  });
  return { rows: out, fieldsInRaw: [...dropped].sort() };
}

/**
 * The shape of an event's first line with the variable parts masked: leading timestamp removed,
 * then timestamps, UUIDs, IPs, long hex ids and numbers replaced by <*>. Events with the same
 * pattern are the same message repeated.
 */
export function eventPattern(raw: string): string {
  const line = raw.split('\n', 1)[0];
  return line
    .replace(/^\s*\[?\d{4}-\d{2}-\d{2}[T ][\d:.,]+(Z|[+-]\d{2}:?\d{2})?\]?\s*/, '')
    .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.,]+(Z|[+-]\d{2}:?\d{2})?/g, '<*>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<*>')
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '<*>')
    .replace(/\b(0x)?[0-9a-f]*\d[0-9a-f]*\b/gi, (m) => (m.length >= 8 || /^\d+$/.test(m) || m.startsWith('0x') ? '<*>' : m))
    .replace(/\d+(\.\d+)?/g, '<*>')
    .replace(/(<\*>[\s.:,-]*){2,}/g, '<*> ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

export interface EventPattern {
  pattern: string;
  count: number;
  first: string | undefined;
  last: string | undefined;
  hosts: string[];
}

/**
 * Groups raw events by pattern. Keeps the first `examplesPer` events of each pattern, in their
 * original order, and reports every pattern with its count, time span and hosts. A burst of the
 * same error then costs a couple of rows instead of fifty. Counts cover the rows fetched, not
 * every event the job matched.
 */
export function groupRawRows<T extends Record<string, string | string[]>>(
  rows: T[],
  examplesPer = 2,
  maxPatterns = 15,
): { rows: T[]; keptIndex: number[]; patterns: EventPattern[]; duplicatesOmitted: number } {
  const groups = new Map<string, EventPattern & { shown: number }>();
  const kept: T[] = [];
  const keptIndex: number[] = [];
  rows.forEach((row, i) => {
    if (typeof row._raw !== 'string') {
      kept.push(row);
      keptIndex.push(i);
      return;
    }
    const key = eventPattern(row._raw);
    const t = typeof row._time === 'string' ? row._time : undefined;
    const host = typeof row.host === 'string' ? row.host : undefined;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { pattern: key, count: 0, first: t, last: t, hosts: [], shown: 0 }));
    g.count++;
    if (t && (!g.first || t < g.first)) g.first = t;
    if (t && (!g.last || t > g.last)) g.last = t;
    if (host && !g.hosts.includes(host) && g.hosts.length < 5) g.hosts.push(host);
    if (g.shown < examplesPer) {
      g.shown++;
      kept.push(row);
      keptIndex.push(i);
    }
  });
  const patterns = [...groups.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, maxPatterns)
    .map(({ shown, ...p }) => p);
  return { rows: kept, keptIndex, patterns, duplicatesOmitted: rows.length - kept.length };
}

export interface ShapeOptions {
  /** Fields asked for by name: never dropped as duplicates of _raw. */
  keepFields?: string[];
  /** Group repeated raw events into patterns (default true). */
  group?: boolean;
}

/**
 * Everything done to Splunk rows before the model sees them: internal fields dropped and long
 * values capped; for raw events, extracted fields that repeat _raw dropped and repeated events
 * grouped into patterns; then whole rows kept up to a size budget (smaller for raw events).
 */
export function shapeResults(rows: Array<Record<string, unknown>>, maxRows: number, o: ShapeOptions = {}) {
  let out = compactResults(rows, maxRows);
  const total = out.length;
  const hasRaw = out.some((r) => typeof r._raw === 'string');
  let fieldsInRaw: string[] = [];
  let patterns: EventPattern[] | undefined;
  let duplicatesOmitted = 0;
  let keptIndex: number[] | undefined;
  if (hasRaw) {
    ({ rows: out, fieldsInRaw } = slimRawRows(out, o.keepFields));
    if (o.group !== false) {
      const g = groupRawRows(out);
      if (g.duplicatesOmitted > 0) ({ rows: out, keptIndex, patterns, duplicatesOmitted } = g);
    }
  }
  const { rows: fitted, droppedForSize } = fitRowsToBudget(out, hasRaw ? RAW_EVENT_CHAR_BUDGET : TABLE_CHAR_BUDGET);
  // Input rows covered by what is returned: rows grouped into a pattern count as read, rows left
  // out for size do not. Paging continues from here.
  const consumed = droppedForSize > 0 ? (keptIndex ? keptIndex[fitted.length] : fitted.length) : total;
  return {
    rows: fitted,
    droppedForSize,
    consumed,
    ...(fieldsInRaw.length ? { fieldsInRaw } : {}),
    ...(patterns ? { patterns, duplicatesOmitted } : {}),
  };
}

/** Job messages explaining what shapeResults left out. */
export function shapeMessages(s: { droppedForSize: number; duplicatesOmitted?: number }): string[] {
  const m: string[] = [];
  if (s.duplicatesOmitted) {
    m.push(
      `INFO: ${s.duplicatesOmitted} events repeating a pattern already shown were left out; "patterns" has the count, time span and hosts of each. Use stats for exact counts over all events, or splunk_get_results with group: false for every row.`,
    );
  }
  if (s.droppedForSize > 0) {
    m.push(
      `INFO: ${s.droppedForSize} more rows were fetched but left out to stay within the size budget. Use stats/table/fields to return fewer or smaller rows, or splunk_get_results with an offset to page.`,
    );
  }
  return m;
}
