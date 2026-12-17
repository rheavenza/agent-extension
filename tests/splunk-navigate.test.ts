import { afterEach, describe, expect, it } from 'vitest';
import { diagnoseEmptySearch, locateData, type SplunkTarget } from '../lib/splunk/client';
import {
  buildLocateSpl,
  buildScopeCheckSpl,
  cleanLocateQuery,
  diagnoseEmpty,
  globMatch,
  hostVariants,
  largeResultHint,
  parseBaseScope,
  summarizeLocate,
} from '../lib/splunk/navigate';

describe('hostVariants', () => {
  it('adds the short name and a short.* pattern for FQDNs, keeps IPs as they are', () => {
    expect(hostVariants(['WEB01.corp.example.com', '10.1.2.3', 'web01'])).toEqual([
      'web01.corp.example.com',
      'web01',
      'web01.*',
      '10.1.2.3',
    ]);
  });
  it('strips URL schemes and ports, and drops unsafe values', () => {
    expect(hostVariants(['https://api.example.com:8443/x', 'bad"host'])).toEqual(['api.example.com', 'api', 'api.*']);
  });
});

describe('locate SPL', () => {
  it('searches every index by host field and terms with tstats', () => {
    const spl = buildLocateSpl(cleanLocateQuery({ hosts: ['web01'], terms: ['ORA-01017'] }));
    expect(spl).toBe(
      '| tstats count min(_time) as firstTime max(_time) as lastTime where index=* (host="web01" OR host="web01.*") (TERM(ORA-01017)) by index sourcetype host | sort - count | head 50',
    );
  });
  it('matches hosts as text tokens without wildcards, and restricts indexes', () => {
    const spl = buildLocateSpl(cleanLocateQuery({ hosts: ['web01.corp'], indexes: ['app', 'os'], hostsAsTerms: true }));
    expect(spl).toContain('where (index="app" OR index="os") (TERM(web01.corp) OR TERM(web01))');
  });
  it('rejects multi-token terms and empty queries', () => {
    expect(() => cleanLocateQuery({ terms: ['two words'] })).toThrow(/single token/);
    expect(() => cleanLocateQuery({})).toThrow(/at least one/);
  });
  it('ranks rows and suggests base searches', () => {
    const r = summarizeLocate([
      { index: 'os', sourcetype: 'syslog', host: 'web01', count: '5', firstTime: '1700000000', lastTime: '1700000600' },
      { index: 'app', sourcetype: 'java', host: 'web01', count: '40' },
    ]);
    expect(r.total).toBe(45);
    expect(r.indexes).toEqual([{ index: 'app', count: 40 }, { index: 'os', count: 5 }]);
    expect(r.rows[1].firstTime).toBe('2023-11-14T22:13:20Z');
    expect(r.suggested_base_searches[0]).toBe('index="app" sourcetype="java" host="web01"');
  });
});

describe('parseBaseScope', () => {
  it('reads index, sourcetype and host from the base search only', () => {
    expect(parseBaseScope('search index=app sourcetype="java:log" host=web* error | stats count by host')).toEqual({
      indexes: ['app'],
      sourcetypes: ['java:log'],
      hosts: ['web*'],
    });
  });
  it('ignores negated filters and generating searches', () => {
    expect(parseBaseScope('index=app NOT host=web02 host!=web03')).toEqual({ indexes: ['app'], sourcetypes: [], hosts: [] });
    expect(parseBaseScope('| tstats count where index=app')).toBeNull();
    expect(parseBaseScope('error host=web01')).toBeNull();
  });
  it('builds a tstats check over the indexes only', () => {
    expect(buildScopeCheckSpl({ indexes: ['a', 'b'], sourcetypes: ['x'], hosts: [] })).toBe(
      '| tstats count max(_time) as lastTime where (index="a" OR index="b") by index sourcetype host | sort - count | head 1000',
    );
  });
});

describe('diagnoseEmpty', () => {
  const rows = [
    { index: 'app', sourcetype: 'java', host: 'web01.corp', count: '100' },
    { index: 'app', sourcetype: 'java', host: 'web02.corp', count: '50' },
    { index: 'app', sourcetype: 'nginx', host: 'lb01', count: '10' },
  ];
  it('says when the index has no data', () => {
    expect(diagnoseEmpty({ indexes: ['ap'], sourcetypes: [], hosts: [] }, []).verdict).toBe('no_index_data');
  });
  it('names sourcetypes that do have data', () => {
    const d = diagnoseEmpty({ indexes: ['app'], sourcetypes: ['log4j'], hosts: [] }, rows);
    expect(d.verdict).toBe('sourcetype_mismatch');
    expect(d.try_instead).toEqual(['java (150)', 'nginx (10)']);
  });
  it('names hosts that do have data in the sourcetype', () => {
    const d = diagnoseEmpty({ indexes: ['app'], sourcetypes: ['java'], hosts: ['web01'] }, rows);
    expect(d.verdict).toBe('host_mismatch');
    expect(d.try_instead).toEqual(['web01.corp (100)', 'web02.corp (50)']);
    expect(d.counts).toEqual({ index: 160, sourcetype: 150, host: 0 });
  });
  it('blames terms and filters when the scope has data, matching wildcards case-insensitively', () => {
    const d = diagnoseEmpty({ indexes: ['app'], sourcetypes: ['JAVA'], hosts: ['web01*'] }, rows, true);
    expect(d.verdict).toBe('filters_exclude_all');
    expect(d.counts.host).toBe(100);
    expect(d.approximate).toBe(true);
  });
  it('globMatch escapes regex characters', () => {
    expect(globMatch('a.b', 'axb')).toBe(false);
    expect(globMatch('web*', 'WEB01')).toBe(true);
  });
});

describe('largeResultHint', () => {
  it('only fires for big raw-event searches', () => {
    expect(largeResultHint({ sid: 's', eventCount: 50_000, returned: 50, transforming: false })).toMatch(/splunk_field_summary with sid s/);
    expect(largeResultHint({ sid: 's', eventCount: 50_000, returned: 50, transforming: true })).toBeNull();
    expect(largeResultHint({ sid: 's', eventCount: 120, returned: 50, transforming: false })).toBeNull();
  });
});

// --- client calls against a fake Splunk -------------------------------------------------------

const target: SplunkTarget = { tabId: 7, origin: 'https://splunk.test', base: '/en-US', app: 'search' };

/** Fake Splunk that answers each job with the rows returned by `answer(search)`. */
function fakeSplunk(answer: (search: string) => Array<Record<string, unknown>>) {
  const searches: string[] = [];
  const jobs = new Map<string, Array<Record<string, unknown>>>();
  const reply = (body: unknown) => [{ result: { ok: true, status: 200, text: JSON.stringify(body), hasToken: true, url: '' } }];
  (globalThis as any).chrome = {
    tabs: { get: async () => ({ id: 7, status: 'complete' }) },
    scripting: {
      executeScript: async ({ args: [url, method, form] }: { args: [string, string, Record<string, string> | null] }) => {
        if (url.endsWith('/services/search/jobs') && method === 'POST') {
          const sid = `sid${jobs.size + 1}`;
          searches.push(form!.search);
          jobs.set(sid, answer(form!.search));
          return reply({ sid });
        }
        const sid = /jobs\/(sid\d+)/.exec(url)?.[1] ?? '';
        if (url.includes('/results')) return reply({ results: jobs.get(sid), fields: [] });
        return reply({ entry: [{ content: { isDone: true, dispatchState: 'DONE', resultCount: jobs.get(sid)?.length ?? 0 } }] });
      },
    },
  };
  return searches;
}

afterEach(() => {
  delete (globalThis as any).chrome;
});

describe('locateData', () => {
  it('falls back to text tokens when the host field has nothing', async () => {
    const searches = fakeSplunk((s) => (s.includes('TERM(web01)') ? [{ index: 'net', sourcetype: 'syslog', host: 'relay1', count: '3' }] : []));
    const r = await locateData(target, { hosts: ['web01'], timeoutSec: 5 });
    expect(searches).toHaveLength(2);
    expect(r.matchedBy).toBe('raw_text');
    expect(r.rows[0]).toMatchObject({ index: 'net', host: 'relay1', count: 3 });
    expect(r.messages.join(' ')).toMatch(/searched as text tokens/);
  });
});

describe('diagnoseEmptySearch', () => {
  it('runs a tstats check over the search scope', async () => {
    const searches = fakeSplunk(() => [{ index: 'app', sourcetype: 'java', host: 'web02', count: '9' }]);
    const d = await diagnoseEmptySearch(target, { spl: 'index=app host=web01 timeout', timeoutSec: 5 });
    expect(searches[0]).toMatch(/^\| tstats count max\(_time\) as lastTime where \(index="app"\)/);
    expect(d?.verdict).toBe('host_mismatch');
  });
  it('skips searches without an index', async () => {
    const searches = fakeSplunk(() => []);
    expect(await diagnoseEmptySearch(target, { spl: 'error', timeoutSec: 5 })).toBeNull();
    expect(searches).toHaveLength(0);
  });
});
