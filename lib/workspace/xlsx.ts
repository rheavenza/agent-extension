/**
 * Turns an .xlsx workbook's XML parts into text: one section per sheet, one CSV line per row,
 * starting with the row number. Formulas show their last calculated value.
 *
 * The XML is scanned with a tokenizer instead of a DOM, because a large sheet's DOM takes many
 * times its size in memory.
 */
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const unescapeXml = (s: string) =>
  s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) => {
    const code = hex ? parseInt(hex, 16) : dec ? Number(dec) : null;
    if (code != null) return code <= 0x10ffff ? String.fromCodePoint(code) : '';
    return ENTITIES[name] ?? all;
  });

const attr = (attrs: string, name: string): string | undefined => {
  const m = new RegExp(`(?:^|\\s)(?:\\w+:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? unescapeXml(m[1] ?? m[2]) : undefined;
};

/** Every element with this local name: its attributes, and its content if it has any. */
function* elements(xml: string, name: string): Generator<{ attrs: string; body: string }> {
  const re = new RegExp(`<((?:\\w+:)?)${name}((?:\\s[^>]*?)?)(/?)>`, 'g');
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    if (m[3]) {
      yield { attrs: m[2], body: '' };
      continue;
    }
    const close = `</${m[1]}${name}>`;
    const end = xml.indexOf(close, re.lastIndex);
    if (end < 0) return;
    yield { attrs: m[2], body: xml.slice(re.lastIndex, end) };
    re.lastIndex = end + close.length;
  }
}

/** The text of a shared or inline string: its <t> runs, without phonetic hints. */
function stringText(body: string): string {
  let out = '';
  for (const t of elements(body.replace(/<((?:\w+:)?)rPh\b[\s\S]*?<\/\1rPh>/g, ''), 't')) out += unescapeXml(t.body);
  return out;
}

const columnIndex = (ref: string) => {
  let n = 0;
  for (const c of ref.replace(/\d+$/, '')) n = n * 26 + c.charCodeAt(0) - 64;
  return n - 1;
};

/** Which cell styles are dates or times. Excel stores those as day numbers. */
function dateStyles(styles: string): boolean[] {
  const custom = new Map<number, string>();
  for (const f of elements(styles, 'numFmt')) custom.set(Number(attr(f.attrs, 'numFmtId')), attr(f.attrs, 'formatCode') ?? '');
  const isDate = (id: number) => {
    if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47)) return true;
    // Letters outside quotes, escapes and [colour/locale] blocks; [h], [m] and [s] are durations.
    const code = (custom.get(id) ?? '').replace(/"[^"]*"|\\.|\[(?![hms]+\])[^\]]*\]/gi, '');
    return /[dyhs]|m{2,}/i.test(code) && !/general/i.test(code);
  };
  const [xfs] = elements(styles, 'cellXfs');
  return xfs ? [...elements(xfs.body, 'xf')].map((x) => isDate(Number(attr(x.attrs, 'numFmtId') ?? 0))) : [];
}

function dateText(serial: number, date1904: boolean): string {
  // Excel's 1900 system counts a 29 Feb 1900 that never existed, so day 1-59 are off by one.
  const days = date1904 ? serial + 1462 : serial < 60 ? serial + 1 : serial;
  const d = new Date(Math.round((days - 25569) * 86_400) * 1000);
  if (Number.isNaN(d.getTime())) return String(serial);
  const iso = d.toISOString();
  if (serial < 1 && !date1904) return iso.slice(11, 19); // a time of day
  return Number.isInteger(serial) ? iso.slice(0, 10) : iso.slice(0, 19).replace('T', ' ');
}

const csv = (v: string) => {
  const t = v.replace(/\s*[\r\n]+\s*/g, ' ');
  return /[",]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};

export function xlsxToText(part: (path: string) => string | undefined, maxChars: number): { text: string; sheets: number } {
  const workbook = part('xl/workbook.xml');
  if (!workbook) throw new Error('This is not a readable Excel workbook.');
  const targets = new Map<string, string>();
  for (const r of elements(part('xl/_rels/workbook.xml.rels') ?? '', 'Relationship')) {
    const t = attr(r.attrs, 'Target') ?? '';
    targets.set(attr(r.attrs, 'Id') ?? '', t.startsWith('/') ? t.slice(1) : `xl/${t.replace(/^\.\//, '')}`);
  }
  const strings = [...elements(part('xl/sharedStrings.xml') ?? '', 'si')].map((s) => stringText(s.body));
  const dates = dateStyles(part('xl/styles.xml') ?? '');
  const [pr] = elements(workbook, 'workbookPr');
  const date1904 = /^(1|true)$/.test(attr(pr?.attrs ?? '', 'date1904') ?? '');

  const cellText = (attrs: string, body: string): string => {
    const type = attr(attrs, 't');
    if (type === 'inlineStr') return stringText(body);
    const [v] = elements(body, 'v');
    if (!v) return '';
    const raw = unescapeXml(v.body);
    if (type === 's') return strings[Number(raw)] ?? '';
    if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
    if (type === 'str' || type === 'e' || type === 'd') return raw;
    return dates[Number(attr(attrs, 's') ?? 0)] && raw !== '' ? dateText(Number(raw), date1904) : raw;
  };

  const out: string[] = [];
  let size = 0;
  const push = (line: string) => {
    size += line.length + 1;
    if (size > maxChars) throw new Error('This workbook has more data than one workspace file can hold. Ask for a smaller export.');
    out.push(line);
  };
  let sheets = 0;
  for (const s of elements(workbook, 'sheet')) {
    const xml = part(targets.get(attr(s.attrs, 'id') ?? '') ?? '');
    if (xml == null) continue; // a chart sheet
    sheets++;
    const hidden = /hidden/i.test(attr(s.attrs, 'state') ?? '') ? ' (hidden)' : '';
    push(`${sheets > 1 ? '\n' : ''}=== Sheet: ${attr(s.attrs, 'name') ?? sheets}${hidden} (row number, then cells from column A as CSV) ===`);
    let rowNo = 0;
    for (const row of elements(xml, 'row')) {
      rowNo = Number(attr(row.attrs, 'r') ?? rowNo + 1);
      const cells: string[] = [];
      let col = -1;
      for (const c of elements(row.body, 'c')) {
        const ref = attr(c.attrs, 'r');
        col = ref ? columnIndex(ref) : col + 1;
        const value = cellText(c.attrs, c.body);
        if (value === '' || col < 0 || col > 16_383) continue;
        while (cells.length < col) cells.push('');
        cells[col] = csv(value);
      }
      if (cells.length) push(`${rowNo},${cells.join(',')}`);
    }
  }
  return { text: out.join('\n'), sheets };
}
