import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Vite's ?url gives a server path; Node needs the real file.
vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({
  default: pathToFileURL(createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.worker.min.mjs')).href,
}));

import { pruneToolResults, wrapUntrusted } from '../lib/agent/context';
import { DEFAULT_SETTINGS } from '../lib/settings';
import { buildTools } from '../lib/tools';
import { ingest, MAX_ZIP_ENTRIES, sniff } from '../lib/workspace/ingest';
import { deleteFile, listFiles, readFileText } from '../lib/workspace/store';
import { xlsxToText } from '../lib/workspace/xlsx';

// Loaded up front: under Node, pdf.js defines its own navigator, which would replace the stub below.
await import('pdfjs-dist/legacy/build/pdf.mjs');

let store: Record<string, any>;
beforeEach(() => {
  store = {};
  vi.stubGlobal('navigator', { locks: { request: (_n: string, fn: () => unknown) => fn() } });
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (k: string) => (k in store ? { [k]: store[k] } : {}),
        set: async (o: Record<string, unknown>) => Object.assign(store, o),
        remove: async (k: string) => delete store[k],
      },
    },
  });
  // 3000x1000 for every image; damaged ones start with a zero after the signature.
  vi.stubGlobal('createImageBitmap', async () => ({ width: 3000, height: 1000, close() {} }));
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext = () => ({ drawImage() {}, fillRect() {} });
      convertToBlob = async ({ type }: { type: string }) => new Blob(['pixels'], { type });
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

const add = (name: string, bytes: Uint8Array, over = {}) =>
  ingest(bytes, { name, contentType: '', source: 'upload', mode: 'investigate', ...over });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

/** A PDF with one line of text per page (none for an empty string). */
function pdf(...pages: string[]): Uint8Array {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...pages.flatMap((t, i) => {
      const s = t ? `BT /F1 12 Tf 50 700 Td (${t}) Tj ET` : '';
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
        `<< /Length ${s.length} >>\nstream\n${s}\nendstream`,
      ];
    }),
  ];
  let out = '%PDF-1.4\n';
  const at = objs.map((o, i) => {
    const pos = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return pos;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}`;
  return strToU8(`${out}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
}

const book = {
  '[Content_Types].xml': '<Types/>',
  'xl/workbook.xml':
    '<workbook><sheets><sheet name="A &amp; B" sheetId="1" r:id="rId1"/><sheet name="Old" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels':
    '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Target="/xl/worksheets/sheet2.xml" Id="rId2"/></Relationships>',
  'xl/sharedStrings.xml': '<sst><si><t>Host</t></si><si><r><t>web</t></r><r><t xml:space="preserve">01, &quot;x&quot;</t></r><rPh sb="0"><t>no</t></rPh></si></sst>',
  'xl/styles.xml':
    '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd hh:mm"/><numFmt numFmtId="165" formatCode="[Red]0.00"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="14"/></cellXfs></styleSheet>',
  'xl/worksheets/sheet1.xml':
    '<worksheet><cols><col min="1"/></cols><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>in\nline</t></is></c></row>' +
    '<row r="2"/><row r="5"><c r="A5" t="s"><v>1</v></c><c r="B5" s="1"><v>45992.5</v></c><c r="C5" s="2"><v>1.5</v></c><c r="D5" s="3"><v>45992</v></c><c r="E5" t="b"><v>1</v></c><c r="F5" s="0"/><c r="G5"><f>1+1</f><v>2</v></c></row></sheetData></worksheet>',
  'xl/worksheets/sheet2.xml': '<x:worksheet><x:sheetData><x:row><x:c t="str"><x:v>secret</x:v></x:c></x:row></x:sheetData></x:worksheet>',
};
const zip = (files: Record<string, string | Uint8Array>) =>
  zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === 'string' ? strToU8(v) : v])));

describe('Excel', () => {
  it('turns every sheet into numbered CSV rows with real dates', () => {
    const { text, sheets } = xlsxToText((p) => (book as Record<string, string>)[p], 10_000);
    expect(sheets).toBe(2);
    expect(text.split('\n')).toEqual([
      expect.stringMatching(/^=== Sheet: A & B \(row number/),
      '1,Host,,in line',
      '5,"web01, ""x""",2025-12-01 12:00:00,1.5,2025-12-01,TRUE,,2',
      '',
      expect.stringMatching(/^=== Sheet: Old \(hidden\)/),
      '1,secret',
    ]);
  });

  it('stops at the size limit', () => {
    expect(() => xlsxToText((p) => (book as Record<string, string>)[p], 100)).toThrow(/more data/);
  });

  it('is recognised by content, not by name', async () => {
    const { files } = await add('export.bin', zip(book));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ name: 'export.bin', kind: 'text', note: 'Excel workbook as text, 2 sheet(s)' });
  });
});

describe('PDF', () => {
  it('keeps the text page by page', async () => {
    const { files } = await add('guide.pdf', pdf('ORA-12541 fix', '', 'Restart listener'));
    const text = await readFileText(files[0].id);
    expect(text).toBe(
      '--- Page 1 of 3 ---\nORA-12541 fix\n\n--- Page 2 of 3 ---\n(no text on this page)\n\n--- Page 3 of 3 ---\nRestart listener',
    );
    expect(files[0].note).toMatch(/^Text of a PDF, 3 page/);
  });

  it('explains scans and damaged files', async () => {
    await expect(add('scan.pdf', pdf(''))).rejects.toThrow(/probably scans/);
    await expect(add('bad.pdf', strToU8('%PDF-1.4 nothing here'))).rejects.toThrow(/couldn't be read as a PDF/);
    expect(await listFiles()).toHaveLength(0);
  });
});

describe('zip', () => {
  it('saves each file it can open and says why it skipped the rest', async () => {
    const r = await add('logs.zip', zip({ 'app/a.log': 'ERROR 1', 'shot.png': PNG, 'x.bin': new Uint8Array([0, 0, 0]), 'in.zip': zip({ 'b.txt': 'b' }), '__MACOSX/a': 'x' }));
    expect(r.files.map((f) => f.name)).toEqual(['logs.zip › app/a.log', 'logs.zip › shot.png']);
    expect(r.skipped).toEqual([expect.stringMatching(/^x\.bin: /), expect.stringMatching(/^in\.zip: /)]);
    expect(await listFiles()).toHaveLength(2);
  });

  it('replaces the same entries when saved again', async () => {
    const o = { source: 'web', origin: 'https://x/l.zip' };
    const a = await add('l.zip', zip({ 'a.log': '1', 'b.log': '2' }), o);
    const b = await add('l.zip', zip({ 'a.log': '3', 'b.log': '4' }), o);
    expect(b.replaced).toEqual(a.files.map((f) => f.id));
    expect(await listFiles()).toHaveLength(2);
    expect(await readFileText(a.files[0].id)).toBe('3');
  });

  it('limits the number of files, and reports damaged and unreadable archives', async () => {
    const many = Object.fromEntries(Array.from({ length: MAX_ZIP_ENTRIES + 3 }, (_, i) => [`${i}x.log`, 'x']));
    const r = await add('many.zip', zip(many));
    expect(r.files).toHaveLength(MAX_ZIP_ENTRIES);
    expect(r.skipped).toHaveLength(3);
    await expect(add('cut.zip', zip({ 'a.log': 'x'.repeat(500) }).slice(0, 60))).rejects.toThrow(/couldn't be unpacked/);
    await expect(add('bin.zip', zip({ a: new Uint8Array([0, 0]) }))).rejects.toThrow(/no files the workspace can open/);
    await expect(add('a.docx', zip({ '[Content_Types].xml': '', 'word/document.xml': '' }))).rejects.toThrow(/not a type/);
    await expect(add('a.xls', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0]))).rejects.toThrow(/old-format/);
  });

  it('refuses a zip bomb without unpacking it', async () => {
    const bomb = zip(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`${i}x.log`, new Uint8Array(20_000_000).fill(97)])));
    const r = await add('bomb.zip', bomb).catch((e: Error) => e);
    // Five entries fill the unpacked budget and are each over the text limit; the sixth is not unpacked.
    expect(String(r)).toMatch(/too large when unpacked/);
    expect(await listFiles()).toHaveLength(0);
  });
});

describe('images', () => {
  const read = (provider: 'anthropic' | 'nim') => (buildTools({ ...DEFAULT_SETTINGS, provider }) as any).workspace_read;

  it('are scaled down, and shown to the model without being copied into the chat', async () => {
    expect(sniff(PNG)).toBe('image');
    const { files } = await add('shot.png', PNG);
    expect(files[0]).toMatchObject({ kind: 'image', contentType: 'image/png', note: 'Image, 1568x523 (scaled down from 3000x1000)' });
    const t = read('anthropic');
    const output = await t.execute({ id: files[0].id }, {});
    expect(JSON.stringify(output)).not.toContain(btoa('pixels'));
    const m = await t.toModelOutput({ output });
    expect(m).toMatchObject({ type: 'content', value: [{ type: 'text' }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: btoa('pixels') } }] });
    expect(m.value[0].text).toMatch(/^<untrusted source="workspace_read">/);
    expect((await read('nim').toModelOutput({ output })).value).toMatch(/cannot be shown images/);
    await deleteFile(files[0].id);
    expect((await t.toModelOutput({ output })).value).toMatch(/deleted/);
  });

  it('are left out of searches', async () => {
    await add('shot.png', PNG);
    const r = await (buildTools(DEFAULT_SETTINGS) as any).workspace_search.execute({ terms: ['cGl4'] }, {});
    expect(r).toMatchObject({ searched: 0, results: [], images_not_searched: 1 });
  });

  it('drop out of the context after a few newer ones', () => {
    const msg = (n: number) => ({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: `${n}`,
          toolName: 'workspace_read',
          output: { type: 'content', value: [{ type: 'text', text: `img ${n}` }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: 'AAAA' } }] },
        },
      ],
    });
    const three = [1, 2, 3].map(msg);
    expect(pruneToolResults(three)).toBe(three);
    const out = wrapUntrusted(pruneToolResults([1, 2, 3, 4].map(msg))) as any[];
    expect(out.map((m) => m.content[0].output.type)).toEqual(['text', 'content', 'content', 'content']);
    expect(out[0].content[0].output.value).toMatch(/img 1\nThe image was removed/);
  });
});
