import { afterEach, describe, expect, it } from 'vitest';
import { wrapText } from '../lib/agent/context';
import { profileSourcetype, type SplunkTarget } from '../lib/splunk/client';
import { buildLedger, findEarlierSearch, renderLedger, searchKey } from '../lib/splunk/ledger';
import { buildProfileSpl, isKeyField } from '../lib/splunk/navigate';
import { buildTools } from '../lib/tools';
import { DEFAULT_SETTINGS } from '../lib/settings';

const call = (id: string, toolName: string, input: unknown) => ({
  role: 'assistant',
  content: [{ type: 'tool-call', toolCallId: id, toolName, input }],
});
const result = (id: string, toolName: string, output: unknown) => ({
  role: 'tool',
  content: [{ type: 'tool-result', toolCallId: id, toolName, output }],
});

const history = [
  { role: 'user', content: 'Investigate INC1' },
  call('a', 'splunk_locate', { hosts: ['web01'] }),
  result('a', 'splunk_locate', {
    type: 'json',
    value: { sid: 'L1', search: '| tstats ...', earliest: '-24h', latest: 'now', total: 45, indexes: [{ index: 'app', count: 40 }], matchedBy: 'host_field', viewUrl: 'https://s/L1' },
  }),
  call('b', 'splunk_search', { spl: 'index=app host=web01 timeout', earliest: '-4h' }),
  // Already wrapped as untrusted by an earlier step, and trimmed: meta is still there.
  result('b', 'splunk_search', {
    type: 'text',
    value: wrapText('splunk_search', JSON.stringify({ sid: 'S1', search: 'search index=app host=web01 timeout', earliest: '-4h', latest: 'now', resultCount: 0, empty_diagnosis: { verdict: 'host_mismatch' }, viewUrl: 'https://s/S1', trimmed: true })),
  }),
  call('c', 'splunk_search', { spl: 'index=app bad(' }),
  result('c', 'splunk_search', { type: 'error-text', value: 'Splunk search failed: Unbalanced parentheses' }),
  call('d', 'splunk_timeline', { spl: 'index=app error' }),
  result('d', 'splunk_timeline', { type: 'json', value: { sid: 'T1', search: 'search index=app error | timechart', total: 900, onset: { time: '2026-12-17T01:00:00Z' } } }),
  call('e', 'splunk_get_results', { sid: 'S1' }),
];

describe('search ledger', () => {
  it('lists every search tool call in order, with outcomes, from json, wrapped and error results', () => {
    const l = buildLedger(history);
    expect(l.map((e) => [e.n, e.tool, e.sid, e.count, e.note ?? e.error])).toEqual([
      [1, 'splunk_locate', 'L1', 45, 'top index app'],
      [2, 'splunk_search', 'S1', 0, 'empty: host_mismatch'],
      [3, 'splunk_search', undefined, undefined, 'Splunk search failed: Unbalanced parentheses'],
      [4, 'splunk_timeline', 'T1', 900, 'onset 2026-12-17T01:00:00Z'],
    ]);
  });

  it('renders Markdown lines with job links', () => {
    const md = renderLedger(buildLedger(history));
    expect(md).toContain('2. splunk_search: `search index=app host=web01 timeout` (-4h → now) [sid S1](https://s/S1) — 0 results, empty: host_mismatch');
    expect(md).toContain('3. splunk_search: `index=app bad(` — failed: Splunk search failed');
    expect(renderLedger([])).toMatch(/no Splunk searches/);
  });

  it('finds an earlier identical search, ignoring whitespace and the leading search keyword', () => {
    expect(findEarlierSearch(history, 'search  index=app host=web01   timeout', '-4h', 'now')?.sid).toBe('S1');
    expect(findEarlierSearch(history, 'index=app host=web01 timeout', '-24h')).toBeNull();
    expect(searchKey('index=a')).toBe(searchKey('search index=a', '-24h', 'now'));
  });
});

describe('profile helpers', () => {
  it('builds a sampling search and rejects unsafe names', () => {
    expect(buildProfileSpl({ index: 'app', sourcetype: 'java:log', host: 'web*' })).toBe(
      'search index="app" sourcetype="java:log" host="web*" | head 1000',
    );
    expect(() => buildProfileSpl({ index: 'app" | delete', sourcetype: 'x' })).toThrow(/not a valid/);
  });
  it('recognises the fields that usually matter', () => {
    for (const f of ['level', 'log_level', 'status', 'http.status_code', 'error_code', 'exception', 'trace_id', 'requestId', 'msg']) {
      expect(isKeyField(f), f).toBe(true);
    }
    for (const f of ['bytes', 'date_hour', 'linecount', 'statusx']) expect(isKeyField(f), f).toBe(false);
  });
});

// --- against a fake Splunk -----------------------------------------------------------------

const target: SplunkTarget = { tabId: 7, origin: 'https://splunk.test', base: '/en-US', app: 'search' };

function fakeSplunk(rows: Array<Record<string, unknown>>, summary: unknown = {}) {
  const urls: string[] = [];
  const reply = (body: unknown) => [{ result: { ok: true, status: 200, text: JSON.stringify(body), hasToken: true, url: '' } }];
  (globalThis as any).chrome = {
    tabs: { get: async () => ({ id: 7, status: 'complete', url: 'https://splunk.test/en-US/app/search/search' }) },
    scripting: {
      executeScript: async ({ args: [url, method] }: { args: [string, string] }) => {
        urls.push(`${method} ${url}`);
        if (url.endsWith('/services/search/jobs') && method === 'POST') return reply({ sid: 'P1' });
        if (url.includes('/summary')) return reply(summary);
        if (url.includes('/results')) return reply({ results: rows, fields: [] });
        return reply({ entry: [{ content: { isDone: true, dispatchState: 'DONE', resultCount: rows.length } }] });
      },
    },
  };
  return urls;
}

afterEach(() => {
  delete (globalThis as any).chrome;
});

describe('profileSourcetype', () => {
  it('returns fields, key fields and short samples', async () => {
    fakeSplunk(
      [
        { _time: 't1', host: 'web01', source: '/var/log/app.log', _raw: 'x'.repeat(900), level: 'ERROR' },
        { _time: 't2', host: 'web01', source: '/var/log/app.log', _raw: 'ok' },
      ],
      {
        event_count: 2,
        fields: {
          level: { count: 2, distinct_count: 2, modes: [{ value: 'ERROR', count: 1 }] },
          bytes: { count: 2, distinct_count: 2, modes: [] },
        },
      },
    );
    const r: any = await profileSourcetype(target, { index: 'app', sourcetype: 'java', timeoutSec: 5 });
    expect(r.events_sampled).toBe(2);
    expect(r.key_fields).toEqual(['level']);
    expect(Object.keys(r.fields)).toEqual(['bytes', 'level']);
    expect(r.samples).toHaveLength(2);
    expect(r.samples[0]._raw).toMatch(/…\[truncated\]$/);
  });

  it('says so when the sourcetype has no events', async () => {
    const urls = fakeSplunk([]);
    const r: any = await profileSourcetype(target, { index: 'app', sourcetype: 'nope', timeoutSec: 5 });
    expect(r.events_sampled).toBe(0);
    expect(r.messages.join(' ')).toMatch(/splunk_locate/);
    expect(urls.some((u) => u.includes('/summary'))).toBe(false);
  });
});

describe('splunk_search dedupe and the ledger tool', () => {
  const exec = (name: string, input: unknown, messages: unknown[]) =>
    (buildTools({ ...DEFAULT_SETTINGS, splunkSyncTab: false }) as any)[name].execute(input, {
      toolCallId: 'x',
      messages,
      abortSignal: new AbortController().signal,
    });

  it('reads the earlier job instead of running the same search again', async () => {
    const urls = fakeSplunk([{ host: 'web01', count: '3' }]);
    const r = await exec('splunk_search', { spl: 'index=app host=web01 timeout', earliest: '-4h', tabId: 7 }, history);
    expect(r.reused).toBe(true);
    expect(r.sid).toBe('S1');
    expect(r.messages[0]).toMatch(/already ran in this chat \(search #2, sid S1\)/);
    expect(urls.some((u) => u.startsWith('POST'))).toBe(false);
  });

  it('runs a new search when the earlier job has expired', async () => {
    const urls = fakeSplunk([{ host: 'web01', count: '3' }]);
    const chromeFake = (globalThis as any).chrome;
    const orig = chromeFake.scripting.executeScript;
    chromeFake.scripting.executeScript = async (a: any) => {
      if (a.args[0].includes('/jobs/S1')) {
        return [{ result: { ok: false, status: 404, text: '{"messages":[{"type":"FATAL","text":"Unknown sid"}]}', hasToken: true, url: '' } }];
      }
      return orig(a);
    };
    const r = await exec('splunk_search', { spl: 'index=app host=web01 timeout', earliest: '-4h', tabId: 7 }, history);
    expect(r.reused).toBeUndefined();
    expect(r.sid).toBe('P1');
    expect(urls.some((u) => u.startsWith('POST'))).toBe(true);
  });

  it('splunk_searches_run returns the Markdown ledger', async () => {
    const r = await exec('splunk_searches_run', {}, history);
    expect(r.count).toBe(4);
    expect(r.markdown).toContain('sid T1 — 900 results');
  });
});
