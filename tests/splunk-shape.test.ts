import { describe, expect, it } from 'vitest';
import { eventPattern, groupRawRows, shapeResults, slimRawRows, RAW_EVENT_CHAR_BUDGET } from '../lib/splunk/spl';

const raw = (i: number, msg = 'Timeout calling upstream payments-api after 30000ms') =>
  `2026-12-16T10:00:${String(i % 60).padStart(2, '0')}.123Z host=web0${i % 4} level=ERROR traceId=${(1e15 + i * 7919).toString(16)} retry=${i % 3} msg="${msg}" user=u${1000 + i}`;

const row = (i: number, msg?: string) => ({
  _time: `2026-12-16T10:00:${String(i % 60).padStart(2, '0')}.123+00:00`,
  _raw: raw(i, msg),
  host: `web0${i % 4}`,
  source: '/var/log/app.log',
  sourcetype: 'app',
  index: 'prod',
  level: 'ERROR',
  traceId: (1e15 + i * 7919).toString(16),
  retry: String(i % 3),
  msg: msg ?? 'Timeout calling upstream payments-api after 30000ms',
  user: `u${1000 + i}`,
  region: 'eu-west-1',
  tag: ['error', 'web'],
});

describe('slimRawRows', () => {
  it('drops fields already in _raw and keeps the rest', () => {
    const { rows, fieldsInRaw } = slimRawRows([row(1)] as any);
    expect(Object.keys(rows[0]).sort()).toEqual(['_raw', '_time', 'host', 'index', 'region', 'source', 'sourcetype', 'tag']);
    expect(fieldsInRaw).toEqual(['level', 'msg', 'retry', 'traceId', 'user']);
  });

  it('only drops a short value when it appears next to its key', () => {
    const { rows } = slimRawRows([{ _raw: 'status 0 of 1 done', code: '0', retry: '1', x: 'a' }] as any);
    expect(rows[0]).toMatchObject({ code: '0', retry: '1' });
    expect(slimRawRows([{ _raw: '{"code": 7}', code: '7' }] as any).rows[0]).not.toHaveProperty('code');
  });

  it('keeps fields asked for by name and leaves table rows alone', () => {
    expect(slimRawRows([row(1)] as any, ['msg']).rows[0]).toHaveProperty('msg');
    const table = [{ host: 'h1', count: '12' }];
    expect(slimRawRows(table).rows[0]).toBe(table[0]);
  });
});

describe('eventPattern', () => {
  it('masks timestamps, ids and numbers so repeats share a pattern', () => {
    expect(eventPattern(raw(1))).toBe(eventPattern(raw(42)));
    expect(eventPattern(raw(1))).not.toBe(eventPattern(raw(1, 'Connection refused by db-primary')));
    expect(eventPattern(raw(1))).not.toMatch(/2026|\d{3}/);
  });

  it('only looks at the first line', () => {
    expect(eventPattern('ERROR boom\n at a.b(c.java:1)')).toBe(eventPattern('ERROR boom\n at x.y(z.java:99)'));
  });
});

describe('groupRawRows', () => {
  it('keeps a few examples per pattern and counts the rest', () => {
    const rows = [...Array.from({ length: 30 }, (_, i) => row(i)), row(99, 'Connection refused by db-primary')] as any[];
    const g = groupRawRows(rows, 2);
    expect(g.rows).toHaveLength(3);
    expect(g.duplicatesOmitted).toBe(28);
    expect(g.keptIndex).toEqual([0, 1, 30]);
    expect(g.patterns[0]).toMatchObject({ count: 30, hosts: ['web00', 'web01', 'web02', 'web03'] });
    expect(g.patterns[0].first! < g.patterns[0].last!).toBe(true);
    expect(g.patterns[1].count).toBe(1);
  });
});

describe('shapeResults', () => {
  it('slims and groups raw events, much smaller than before', () => {
    const rows = Array.from({ length: 50 }, (_, i) => row(i));
    const s = shapeResults(rows, 50);
    expect(s.rows).toHaveLength(2);
    expect(s.duplicatesOmitted).toBe(48);
    expect(s.fieldsInRaw).toContain('msg');
    expect(s.consumed).toBe(50);
    expect(JSON.stringify(s.rows).length).toBeLessThan(JSON.stringify(rows.slice(0, 2)).length);
  });

  it('returns every row with group: false, within the raw-event budget', () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ ...row(i), _raw: raw(i) + ' '.padEnd(400, 'x') }));
    const s = shapeResults(rows, 200, { group: false });
    expect(s.patterns).toBeUndefined();
    expect(JSON.stringify(s.rows).length).toBeLessThanOrEqual(RAW_EVENT_CHAR_BUDGET);
    expect(s.droppedForSize).toBeGreaterThan(0);
    expect(s.consumed).toBe(s.rows.length);
  });

  it('pages past grouped rows but not past rows dropped for size', () => {
    const big = (i: number) => ({ _time: String(i), _raw: `unique ${'abcdefghij'[i % 10]}${'klmnopqrst'[Math.floor(i / 10) % 10]} `.padEnd(1400, 'y') });
    const rows = [row(1), row(2), row(3), ...Array.from({ length: 40 }, (_, i) => big(i))];
    const s = shapeResults(rows, 100);
    expect(s.duplicatesOmitted).toBe(1);
    expect(s.droppedForSize).toBeGreaterThan(0);
    // The first row left out for size sits at this input index; nothing before it is skipped.
    expect(s.consumed).toBe(s.rows.length + 1);
  });

  it('leaves table results untouched', () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ host: `h${i}`, count: String(i) }));
    const s = shapeResults(rows, 50);
    expect(s.rows).toEqual(rows);
    expect(s.fieldsInRaw).toBeUndefined();
    expect(s.patterns).toBeUndefined();
  });
});
