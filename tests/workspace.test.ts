import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pruneToolResults, wrapUntrusted } from '../lib/agent/context';
import { DEFAULT_SETTINGS } from '../lib/settings';
import { buildToolApproval, buildTools } from '../lib/tools';
import { cleanName, decodeText, MAX_FILE_CHARS, MAX_RAW_BYTES, MAX_FILES, readPart, searchText } from '../lib/workspace/core';
import { fileNameFrom } from '../lib/workspace/download';
import { deleteFile, listFiles, readFileText, saveFiles, type NewFile } from '../lib/workspace/store';
import { attachedText, saveUploads } from '../lib/workspace/upload';

const saveFile = async (file: NewFile, text: string) => {
  const r = await saveFiles([{ file, text }]);
  return { file: r.files[0], replaced: r.replaced.length > 0 };
};
const bytes = (s: string) => new TextEncoder().encode(s);

let store: Record<string, any>;
let granted: string[];

beforeEach(() => {
  store = {};
  granted = ['https://shop.example/*'];
  let tail: Promise<unknown> = Promise.resolve();
  vi.stubGlobal('navigator', {
    locks: { request: (_n: string, fn: () => Promise<unknown>) => (tail = tail.then(fn, fn)) },
  });
  const tab = { id: 7, url: 'https://shop.example/reports/list', status: 'complete', active: true };
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (k: string) => (k in store ? { [k]: structuredClone(store[k]) } : {}),
        set: async (o: Record<string, unknown>) => Object.assign(store, structuredClone(o)),
        remove: async (k: string) => delete store[k],
      },
    },
    tabs: { query: async () => [tab], get: async () => tab },
    permissions: { contains: async ({ origins }: { origins: string[] }) => origins.every((o) => granted.includes(o)) },
  });
});
afterEach(() => vi.unstubAllGlobals());

const investigate = { ...DEFAULT_SETTINGS, mode: 'investigate' as const };
const browser = { ...DEFAULT_SETTINGS, mode: 'browser' as const };
const exec = (s: typeof DEFAULT_SETTINGS, name: string, input: unknown) =>
  (buildTools(s) as any)[name].execute(input, { toolCallId: 'c', messages: [], abortSignal: new AbortController().signal });
const upload = (name: string, text: string, mode: 'investigate' | 'browser' = 'investigate') =>
  saveFile({ name, contentType: 'text/plain', source: 'upload', mode }, text).then((r) => r.file);

describe('names and decoding', () => {
  it('cleans file names', () => {
    expect(cleanName('../../etc/pass<wd>\n.log')).toBe('passwd.log');
    expect(cleanName('')).toBe('untitled.txt');
    const long = cleanName('x'.repeat(300) + '.csv');
    expect(long).toHaveLength(120);
    expect(long.endsWith('….csv')).toBe(true);
  });

  it('takes the download name from the header, then the URL', () => {
    expect(fileNameFrom(`attachment; filename="a.txt"; filename*=UTF-8''r%C3%A9sum%C3%A9.txt`, 'https://x/y')).toBe('résumé.txt');
    expect(fileNameFrom('attachment; filename="a b.csv"', 'https://x/y')).toBe('a b.csv');
    expect(fileNameFrom(null, 'https://x/logs/app%20one.log?sig=1')).toBe('app one.log');
    expect(fileNameFrom('attachment; filename="100%.txt"', 'https://x/y')).toBe('100%.txt');
  });

  it('decodes text, including UTF-16 with a BOM and declared charsets', () => {
    expect(decodeText(bytes('héllo'), 'a.log')).toBe('héllo');
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x68, 0, 0x69, 0]), 'a.txt')).toBe('hi');
    expect(decodeText(new Uint8Array([0x63, 0xe9]), 'a.txt', 'text/plain; charset=iso-8859-1')).toBe('cé');
    expect(decodeText(bytes('x'), 'a.txt', 'text/plain; charset=bogus')).toBe('x');
  });

  it('rejects binary files, even when named .txt', () => {
    expect(() => decodeText(new Uint8Array([1, 0, 2, 0, 0, 0, 1]), 'a.txt')).toThrow(/not a type/);
  });
});

describe('reading and searching', () => {
  const text = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}${i === 499 ? ' ERROR boom' : ''}`).join('\n');

  it('pages through a whole file without gaps', () => {
    let out = '';
    let offset: number | undefined = 0;
    while (offset != null) {
      const r = readPart(text, { maxChars: 700, offset }) as any;
      out += r.text;
      offset = r.next_offset;
    }
    expect(out).toBe(text);
    expect(() => readPart('abc', { maxChars: 10, offset: 3 })).toThrow(/past the end/);
    expect(readPart('', { maxChars: 10, offset: 0 }).text).toBe('');
  });

  it('shows the start and end of a long file', () => {
    const r = readPart(text, { maxChars: 600 }) as any;
    expect(r.truncated).toBe(true);
    expect(r.text.startsWith('line 1\n')).toBe(true);
    expect(r.text.endsWith('line 1000')).toBe(true);
  });

  it('returns line numbers and offsets that point at the match', () => {
    const { matches, total } = searchText(text, ['error'], 10);
    expect(total).toBe(1);
    expect(matches[0]).toMatchObject({ line: 500, text: 'line 500 ERROR boom' });
    expect(text.slice(matches[0].offset)).toMatch(/^ERROR boom/);
  });

  it('counts past the limit and cuts very long lines around the match', () => {
    expect(searchText('a\na\na', ['a'], 2)).toMatchObject({ total: 3, matches: [{ line: 1 }, { line: 2 }] });
    const [m] = searchText('x'.repeat(5000) + 'NEEDLE' + 'y'.repeat(5000), ['needle'], 1).matches;
    expect(m.text).toContain('NEEDLE');
    expect(m.text.length).toBeLessThan(410);
  });
});

describe('store', () => {
  it('saves, reopens and deletes files, and keeps every file when saves overlap', async () => {
    const [a] = await Promise.all([upload('a.log', 'A'), upload('b.log', 'B')]);
    expect((await listFiles()).map((f) => f.name)).toEqual(['b.log', 'a.log']);
    expect(await readFileText(a.id)).toBe('A');
    await deleteFile(a.id);
    expect(await listFiles()).toHaveLength(1);
    await expect(readFileText(a.id)).rejects.toThrow(/No file/);
    expect(Object.keys(store)).toHaveLength(2); // the index and b.log
  });

  it('replaces a file saved again from the same place', async () => {
    const f = { name: 'r.csv', contentType: 'text/csv', source: 'web' as const, origin: 'https://x/r.csv', mode: 'browser' as const };
    const one = await saveFile(f, 'old');
    const two = await saveFile(f, 'new');
    expect(two).toMatchObject({ replaced: true, file: { id: one.file.id } });
    expect(await listFiles()).toHaveLength(1);
    expect(await readFileText(one.file.id)).toBe('new');
  });

  it('refuses files over the limits instead of deleting others', async () => {
    await expect(upload('big.log', 'x'.repeat(MAX_FILE_CHARS + 1))).rejects.toThrow(/larger than/);
    store['file:index'] = Array.from({ length: MAX_FILES }, (_, i) => ({ id: `f_${i}`, chars: 1 }));
    await expect(upload('one-more.log', 'x')).rejects.toThrow(/full/);
    expect(await listFiles()).toHaveLength(MAX_FILES);
  });
});

describe('uploads', () => {
  it('saves the text files, reports the others, and names ids in the message', async () => {
    const { saved, errors } = await saveUploads(
      [new File(['ERROR 1'], 'app.log'), new File([new Uint8Array([0, 1, 2])], 'x.exe')],
      'investigate',
    );
    expect(saved.map((f) => f.name)).toEqual(['app.log']);
    expect(errors).toEqual([expect.stringMatching(/^x\.exe is not a type/)]);
    expect(attachedText(' why? ', saved)).toBe(`why?\n\nAttached: app.log (${saved[0].id})`);
    expect(attachedText('', saved)).toMatch(/^Look at the attached file/);
    expect(attachedText(' hi ', [])).toBe('hi');
  });
});

describe('workspace tools', () => {
  it('lists, opens and searches files from both modes in investigate mode', async () => {
    const a = await upload('a.log', 'ok\nERROR 42', 'investigate');
    await upload('b.log', 'fine', 'browser');
    expect((await exec(investigate, 'workspace_files', {})).count).toBe(2);
    expect(await exec(investigate, 'workspace_read', { id: a.id })).toMatchObject({ name: 'a.log', text: 'ok\nERROR 42' });
    const r = await exec(investigate, 'workspace_search', { terms: ['error'] });
    expect(r).toMatchObject({ searched: 2, results: [{ id: a.id, matching_lines: 1, matches: [{ line: 2 }] }] });
    await expect(exec(investigate, 'workspace_read', { id: 'f_nope' })).rejects.toThrow(/workspace_files/);
  });

  it('asks before opening investigate files in browser mode, and leaves them out of open searches', async () => {
    const ticket = await upload('ticket.log', 'secret', 'investigate');
    const own = await upload('own.log', 'secret', 'browser');
    const approve = buildToolApproval(browser) as any;
    expect(await approve.workspace_read({ id: ticket.id })).toMatchObject({ type: 'user-approval', reason: expect.stringContaining('ticket.log') });
    expect(await approve.workspace_read({ id: own.id })).toBe('not-applicable');
    expect(await approve.workspace_search({ terms: ['s'], ids: [own.id, ticket.id] })).toMatchObject({ type: 'user-approval' });
    expect(await approve.workspace_search({ terms: ['s'] })).toBe('not-applicable');
    const r = await exec(browser, 'workspace_search', { terms: ['secret'] });
    expect(r.results.map((x: any) => x.id)).toEqual([own.id]);
    expect(r.not_searched).toMatch(/^1 file/);
    expect(await (buildToolApproval(investigate) as any).workspace_read({ id: ticket.id })).toBe('not-applicable');
  });

  it('trims old reads and marks file contents as untrusted', () => {
    const msg = (value: unknown) => ({
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: 'x', toolName: 'workspace_read', output: { type: 'json', value } }],
    });
    const out = wrapUntrusted(pruneToolResults([msg({ id: 'f', text: 'x'.repeat(5000) }), msg({ id: 'g', text: 'y' })])) as any[];
    expect(out[0].content[0].output.value).toMatch(/^<untrusted source="workspace_read">/);
    expect(out[0].content[0].output.value.length).toBeLessThan(1500);
  });
});

describe('browser_save_file', () => {
  const respond = (body: BodyInit, headers: Record<string, string>, status = 200) => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response(body, { status, headers }));
    vi.stubGlobal('fetch', f);
    return f;
  };

  it('downloads a link relative to the page, with the session, and saves it', async () => {
    const f = respond('a,b\n1,2', { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="r.csv"' });
    const r = await exec(browser, 'browser_save_file', { url: '/export?id=1' });
    expect(f).toHaveBeenCalledWith('https://shop.example/export?id=1', expect.objectContaining({ credentials: 'include' }));
    expect(r).toMatchObject({ saved: true, name: 'r.csv', source: 'web' });
    expect(await readFileText(r.id)).toBe('a,b\n1,2');
  });

  it('explains web pages, HTTP errors, binaries and oversized files, and saves none of them', async () => {
    const go = () => exec(browser, 'browser_save_file', { url: '/f' });
    respond('<html>Log in</html>', { 'content-type': 'text/html' });
    await expect(go()).rejects.toThrow(/web page, not a file/);
    respond('no', {}, 403);
    await expect(go()).rejects.toThrow(/HTTP 403/);
    respond(new Uint8Array([0, 1, 0]), { 'content-type': 'application/x-thing' });
    await expect(go()).rejects.toThrow(/not a type/);
    respond('x', { 'content-type': 'text/plain', 'content-length': String(MAX_RAW_BYTES + 1) });
    await expect(go()).rejects.toThrow(/larger than/);
    respond('x'.repeat(MAX_RAW_BYTES + 1), { 'content-type': 'text/plain' }); // no content-length
    await expect(go()).rejects.toThrow(/larger than/);
    expect(await listFiles()).toHaveLength(0);
  });

  it('needs approval for another site, asks for its access, and does not fetch without it', async () => {
    const f = respond('x', {});
    const { browser_save_file: approve } = buildToolApproval(browser) as any;
    expect(await approve({ url: '/f.log' })).toBe('not-applicable');
    const other = await approve({ url: 'https://cdn.example/f.log' });
    expect(other).toMatchObject({ type: 'user-approval', reason: expect.stringMatching(/^Needs access to https:\/\/cdn\.example\. Downloads/) });
    granted.push('https://cdn.example/*');
    expect((await approve({ url: 'https://cdn.example/f.log' })).reason).toMatch(/^Downloads a file from https:\/\/cdn\.example/);
    granted.length = 0;
    await expect(exec(browser, 'browser_save_file', { url: '/f.log' })).rejects.toThrow(/no access/);
    expect(f).not.toHaveBeenCalled();
  });
});
