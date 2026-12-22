/**
 * Turns the bytes of a file into what the workspace keeps: text for text files, PDFs and Excel
 * workbooks, a scaled-down picture for images, and one file per entry for zips. The type is read
 * from the bytes, because names and content types are often wrong.
 */
import { unzipSync, type UnzipFileInfo } from 'fflate';
import { cleanName, decodeText, formatSize, MAX_FILE_CHARS, MAX_RAW_BYTES, tooLargeMessage, unsupportedMessage, type WorkspaceFile } from './core';
import { shrinkImage } from './image';
import { pdfToText } from './pdf';
import { saveFiles, type NewFile } from './store';
import { xlsxToText } from './xlsx';

type Converted = Pick<WorkspaceFile, 'kind' | 'note' | 'contentType'> & { text: string };

export const MAX_ZIP_ENTRIES = 50;
/** Unpacked bytes read from one zip or workbook, so a zip bomb can't use up the browser's memory. */
const MAX_UNPACKED = 100_000_000;

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

export type FileType = 'pdf' | 'zip' | 'image' | 'ole' | 'text';

export function sniff(b: Uint8Array): FileType {
  if (ascii(b, 0, 1024).includes('%PDF-')) return 'pdf';
  if (/^PK(\x03\x04|\x05\x06)/.test(ascii(b, 0, 4))) return 'zip';
  if (/^(\x89PNG|\xff\xd8\xff|GIF8)/.test(ascii(b, 0, 4)) || (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP')) return 'image';
  if (ascii(b, 0, 2) === 'BM' && b.length > 26 && b[6] === 0 && b[7] === 0 && b[8] === 0 && b[9] === 0) return 'image';
  if (ascii(b, 0, 4) === '\xd0\xcf\x11\xe0') return 'ole';
  return 'text';
}

function unzip(bytes: Uint8Array, name: string, filter?: (f: UnzipFileInfo) => boolean) {
  try {
    return unzipSync(bytes, { filter });
  } catch (e) {
    throw new Error(`${name} couldn't be unpacked (${(e as Error).message}). It may be damaged or password-protected.`);
  }
}

/** Entry names, without unpacking anything. */
function zipNames(bytes: Uint8Array, name: string): string[] {
  const names: string[] = [];
  unzip(bytes, name, (f) => (names.push(f.name), false));
  return names;
}

function convertXlsx(bytes: Uint8Array, name: string): Converted {
  let unpacked = 0;
  const parts = unzip(bytes, name, (f) => {
    if (!/^xl\/(workbook|styles|sharedStrings)\.xml$|^xl\/_rels\/workbook\.xml\.rels$|^xl\/worksheets\/[^/]+\.xml$/i.test(f.name)) return false;
    unpacked += f.originalSize;
    if (unpacked > MAX_UNPACKED) throw new Error('it is too large when unpacked');
    return true;
  });
  const { text, sheets } = xlsxToText((p) => (parts[p] ? new TextDecoder().decode(parts[p]) : undefined), MAX_FILE_CHARS);
  return { kind: 'text', text, contentType: 'text/csv', note: `Excel workbook as text, ${sheets} sheet(s)` };
}

/** Converts one file that is not a plain zip. */
async function convert(bytes: Uint8Array, name: string, type: FileType, contentType: string): Promise<Converted> {
  switch (type) {
    case 'pdf': {
      const { text, pages } = await pdfToText(bytes, name, MAX_FILE_CHARS);
      return { kind: 'text', text, contentType: 'application/pdf', note: `Text of a PDF, ${pages} page(s); pictures in it are not included` };
    }
    case 'image': {
      const { base64, mediaType, size, original } = await shrinkImage(bytes, name);
      return { kind: 'image', text: base64, contentType: mediaType, note: `Image, ${size}${size === original ? '' : ` (scaled down from ${original})`}` };
    }
    case 'zip': {
      const names = zipNames(bytes, name);
      if (names.includes('xl/workbook.xml')) return convertXlsx(bytes, name);
      throw new Error(unsupportedMessage(name));
    }
    case 'ole':
      throw new Error(`${name} is an old-format or password-protected Office file. Ask the user to save it as .xlsx, or as a PDF.`);
    default:
      return { text: decodeText(bytes, name, contentType), contentType };
  }
}

const isOffice = (names: string[]) => names.includes('[Content_Types].xml');

export interface Ingested {
  files: WorkspaceFile[];
  /** Ids that replaced an earlier copy. */
  replaced: string[];
  /** Zip entries that were not saved, each with the reason. */
  skipped: string[];
  archive: boolean;
}

export async function ingest(
  bytes: Uint8Array,
  meta: Pick<NewFile, 'name' | 'contentType' | 'source' | 'origin' | 'mode'>,
): Promise<Ingested> {
  const name = cleanName(meta.name);
  if (bytes.length > MAX_RAW_BYTES) throw new Error(`${name} is larger than ${formatSize(MAX_RAW_BYTES)}, the most one file can be.`);
  const type = sniff(bytes);
  if (type !== 'zip' || isOffice(zipNames(bytes, name))) {
    const { text, ...c } = await convert(bytes, name, type, meta.contentType);
    return { ...(await saveFiles([{ file: { ...meta, ...c, name }, text }])), skipped: [], archive: false };
  }

  const skipped: string[] = [];
  let unpacked = 0;
  let count = 0;
  const entries = unzip(bytes, name, (f) => {
    if (f.name.endsWith('/') || /(^|\/)(__MACOSX\/|\.DS_Store$|Thumbs\.db$)/.test(f.name)) return false;
    const reason =
      count >= MAX_ZIP_ENTRIES
        ? `only the first ${MAX_ZIP_ENTRIES} files are read`
        : f.originalSize > MAX_RAW_BYTES
          ? `larger than ${formatSize(MAX_RAW_BYTES)}`
          : unpacked + f.originalSize > MAX_UNPACKED
            ? 'the zip is too large when unpacked'
            : null;
    if (reason) {
      skipped.push(`${cleanName(f.name)}: ${reason}`);
      return false;
    }
    count++;
    unpacked += f.originalSize;
    return true;
  });
  const items: Array<{ file: NewFile; text: string }> = [];
  for (const [path, data] of Object.entries(entries)) {
    const short = cleanName(path);
    const t = sniff(data);
    try {
      const { text, ...c } = await convert(data, short, t, '');
      if (text.length > MAX_FILE_CHARS) throw new Error(tooLargeMessage(short));
      items.push({
        file: { ...meta, ...c, name: `${name} › ${path.split('/').map(cleanName).join('/')}`, origin: meta.origin && `${meta.origin}#${path}` },
        text,
      });
    } catch (e) {
      skipped.push(`${short}: ${(e as Error).message}`);
    }
  }
  if (!items.length) throw new Error(`${name} has no files the workspace can open.${skipped.length ? ` ${skipped.slice(0, 5).join(' ')}` : ''}`);
  return { ...(await saveFiles(items)), skipped, archive: true };
}
