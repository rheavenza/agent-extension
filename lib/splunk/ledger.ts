/**
 * The search ledger: every Splunk search the agent ran in this chat, rebuilt from the message
 * history on demand. Nothing is stored, so it survives reloads and approval pauses, and it stays
 * complete when older raw results are trimmed from the model's context (their sid, search and
 * counts are kept).
 */
import { readToolValue } from '../agent/context';
import { normalizeSpl, normalizeSplunkTime } from './spl';

/** Tools that run a Splunk search job. */
export const LEDGER_TOOLS = new Set(['splunk_search', 'splunk_timeline', 'splunk_locate', 'splunk_profile']);

export interface LedgerEntry {
  n: number;
  tool: string;
  /** The SPL as run (from the result), or as requested when the call failed. */
  search: string;
  earliest?: string;
  latest?: string;
  sid?: string;
  /** Rows (search), events (timeline), matching events (locate), or events sampled (profile). */
  count?: number;
  /** Short outcome: empty-result verdict, onset, top index, error. */
  note?: string;
  viewUrl?: string;
  reused?: boolean;
  error?: string;
}

type Json = Record<string, any>;

function countOf(tool: string, v: Json): number | undefined {
  const n = tool === 'splunk_timeline' ? v.total : tool === 'splunk_locate' ? v.total : tool === 'splunk_profile' ? v.events_sampled : v.resultCount;
  return typeof n === 'number' ? n : undefined;
}

function noteOf(tool: string, v: Json): string | undefined {
  if (v.reused) return `reused earlier job`;
  if (v.empty_diagnosis?.verdict) return `empty: ${v.empty_diagnosis.verdict}`;
  if (tool === 'splunk_timeline' && v.onset) return `onset ${v.onset.time ?? v.onset}`;
  if (tool === 'splunk_locate' && v.indexes?.[0]) return `top index ${v.indexes[0].index}${v.matchedBy === 'raw_text' ? ' (host as text)' : ''}`;
  if (v.partial) return 'partial (timed out)';
  return undefined;
}

/** Every ledger tool call in the history, in order, with its outcome when the result is there. */
export function buildLedger(messages: ReadonlyArray<any>): LedgerEntry[] {
  const calls = new Map<string, LedgerEntry>();
  const order: string[] = [];
  for (const msg of messages) {
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (!LEDGER_TOOLS.has(part?.toolName)) continue;
      if (msg.role === 'assistant' && part.type === 'tool-call') {
        const input: Json = part.input ?? {};
        const search =
          input.spl ??
          (part.toolName === 'splunk_locate'
            ? `locate ${[...(input.hosts ?? []), ...(input.terms ?? [])].join(' ')}`
            : part.toolName === 'splunk_profile'
              ? `profile index=${input.index} sourcetype=${input.sourcetype}`
              : '');
        calls.set(part.toolCallId, { n: 0, tool: part.toolName, search, earliest: input.earliest, latest: input.latest });
        order.push(part.toolCallId);
      } else if (msg.role === 'tool' && part.type === 'tool-result') {
        const e = calls.get(part.toolCallId);
        if (!e) continue;
        if (part.output?.type === 'error-text' || part.output?.type === 'error-json') {
          e.error = String(part.output.value).slice(0, 200);
          continue;
        }
        const v = readToolValue(part.output)?.value;
        if (!v || typeof v !== 'object') continue;
        Object.assign(e, {
          ...(v.search ? { search: v.search } : {}),
          ...(v.earliest ? { earliest: v.earliest } : {}),
          ...(v.latest ? { latest: v.latest } : {}),
          ...(v.sid ? { sid: v.sid } : {}),
          ...(v.viewUrl ? { viewUrl: v.viewUrl } : {}),
          ...(v.reused ? { reused: true } : {}),
          count: countOf(e.tool, v),
          note: noteOf(e.tool, v),
        });
      }
    }
  }
  return order.map((id, i) => ({ ...calls.get(id)!, n: i + 1 }));
}

/** The key that makes two splunk_search calls the same search. */
export function searchKey(spl: string, earliest?: string, latest?: string): string {
  const s = normalizeSpl(spl).replace(/\s+/g, ' ').trim();
  return `${s}\u0000${normalizeSplunkTime(earliest) ?? '-24h'}\u0000${normalizeSplunkTime(latest) ?? 'now'}`;
}

/** An earlier splunk_search with the same SPL and time range that finished and returned a sid. */
export function findEarlierSearch(messages: ReadonlyArray<any>, spl: string, earliest?: string, latest?: string): LedgerEntry | null {
  const key = searchKey(spl, earliest, latest);
  const hits = buildLedger(messages).filter(
    (e) => e.tool === 'splunk_search' && e.sid && !e.error && !e.reused && searchKey(e.search, e.earliest, e.latest) === key,
  );
  return hits.at(-1) ?? null;
}

/** The ledger as Markdown list lines, ready for the report's "Searches run" section. */
export function renderLedger(entries: LedgerEntry[]): string {
  if (!entries.length) return '(no Splunk searches yet)';
  return entries
    .map((e) => {
      const window = e.earliest || e.latest ? ` (${e.earliest ?? '-24h'} → ${e.latest ?? 'now'})` : '';
      const outcome = e.error ? `failed: ${e.error}` : [e.count != null ? `${e.count} results` : null, e.note].filter(Boolean).join(', ');
      const link = e.sid ? (e.viewUrl ? ` [sid ${e.sid}](${e.viewUrl})` : ` sid ${e.sid}`) : '';
      return `${e.n}. ${e.tool}: \`${e.search.replace(/`/g, "'")}\`${window}${link}${outcome ? ` — ${outcome}` : ''}`;
    })
    .join('\n');
}
